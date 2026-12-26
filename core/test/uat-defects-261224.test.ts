/** 88-IMPL — defects found in a customer's integration test: asset uses, taking down, messages, replacing a file */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { ActorType, EntryStatus } from "@prina/shared";
import { assetUsages, assets, auditLog, permissions, roles, userRoles, users } from "../src/db/schema/index.js";
import { assetConfirmUpload, assetDelete, assetGet, assetReplaceFile, assetRequestUpload, sameKind } from "../src/modules/asset/commands.js";
import { recountAssetUsages } from "../src/modules/entry/asset-usages.js";
import { contentTypeCreate } from "../src/modules/content-type/commands.js";
import { componentCreate } from "../src/modules/content-type/component-commands.js";
import { entryCreate, entryUpdate } from "../src/modules/entry/commands.js";
import { entrySetSeo } from "../src/modules/entry/seo.js";
import { entryDiscardDraft, entryTransition } from "../src/modules/entry/transition-commands.js";
import { entryScheduleSet } from "../src/modules/entry/schedule-commands.js";
import { aiProviderError } from "../src/modules/ai/translate-commands.js";
import { rbacAuthorize } from "../src/modules/rbac/service.js";
import { ForbiddenError, ValidationError } from "../src/lib/errors.js";
import type { CommandCtx } from "../src/commands/context.js";
import { publishEntry, setupTestContext, type TestContext } from "./helpers.js";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
let t: TestContext;

async function send(filename = "a.png", mime = "image/png", body = PNG) {
  const { asset } = await assetRequestUpload.run({ filename, mime, size: body.length, folder: "/" }, t.ctx);
  await t.services.storage.adapter.put(asset.storageKey, body, mime);
  return asset;
}
const upload = async (filename?: string, mime?: string) => (await assetConfirmUpload.run({ id: (await send(filename, mime)).id }, t.ctx)).id;
const usesOf = async (id: string) => (await assetGet.run({ id }, t.ctx)).usages.map((u) => u.field).sort();
const refused = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof ValidationError) return e.details as { issues: string[]; fields: Array<{ path: string; label: string; message: string }> };
    throw e;
  }
  throw new Error("was not refused");
};

beforeAll(async () => {
  t = await setupTestContext();
  await componentCreate.run({ uid: "ud.card", name: "Card", definition: { fields: [{ name: "image", type: "media" }, { name: "text", type: "richtext" }] } }, t.ctx);
  await componentCreate.run(
    { uid: "ud.cards", name: "Card list", definition: { fields: [{ name: "cards", label: "Cards", type: "component", component: "ud.card", repeatable: true, min: 2 }] } },
    t.ctx,
  );
  await componentCreate.run({ uid: "ud.link", name: "Link", definition: { fields: [{ name: "url", label: "Address", type: "text", format: "url" }, { name: "note", type: "text" }] } }, t.ctx);
  await componentCreate.run({ uid: "ud.quote", name: "Quote", definition: { fields: [{ name: "quote", type: "text" }] } }, t.ctx);
  await contentTypeCreate.run(
    {
      uid: "ud_page",
      name: "Page",
      options: { seo: { enabled: true } },
      definition: { fields: [{ name: "title", type: "text" }, { name: "sections", label: "Sections", type: "dynamic_zone", components: ["ud.cards", "ud.link", "ud.quote"] }] },
    },
    t.ctx,
  );
});
afterAll(async () => t.cleanup());

const page = async (sections: unknown[], title = "Page") => (await entryCreate.run({ typeUid: "ud_page", values: { title, sections } }, t.ctx)).entry.id;

describe("uses of an asset", () => {
  it("counts images inside sections and in rich text there, and refuses deleting them", async () => {
    const [a, b] = [await upload(), await upload()];
    const text = { type: "doc", content: [{ type: "image", attrs: { src: `/delivery/assets/${b}`, alt: "", assetId: b } }] };
    await page([{ __component: "ud.cards", cards: [{ image: a, text }, { image: { id: a, alt: "x" } }] }]);
    expect(await usesOf(a)).toEqual(["sections.cards.image"]);
    expect(await usesOf(b)).toEqual(["sections.cards.text"]);
    await expect(assetDelete.run({ id: a }, t.ctx)).rejects.toThrow(/in use/);
  });

  it("counts a published entry's live values and its saved changes, and the share image", async () => {
    const [live, next, share] = [await upload(), await upload(), await upload()];
    const cards = (image: string) => [{ __component: "ud.cards", cards: [{ image }, { image }] }];
    const id = await page(cards(live));
    await publishEntry(t.ctx, "ud_page", id);
    await entryUpdate.run({ typeUid: "ud_page", id, values: { sections: cards(next) } }, t.ctx);
    await entrySetSeo.run({ typeUid: "ud_page", id, seo: { ogImage: share } }, t.ctx);
    expect([await usesOf(live), await usesOf(next), await usesOf(share)]).toEqual([["sections.cards.image"], ["sections.cards.image"], ["seo.ogImage"]]);
    await entryDiscardDraft.run({ typeUid: "ud_page", id }, t.ctx);
    expect([await usesOf(live), await usesOf(next), await usesOf(share)]).toEqual([["sections.cards.image"], [], []]);
  });

  it("counts an asset written as its address", async () => {
    const a = await upload();
    await page([{ __component: "ud.quote", quote: `<img src="/delivery/assets/${a}?w=640">` }]);
    expect(await usesOf(a)).toEqual(["sections.quote"]);
  });

  it("recounts entries saved before the rule", async () => {
    const a = await upload();
    await page([{ __component: "ud.cards", cards: [{ image: a }, { image: a }] }]);
    await t.db.delete(assetUsages).where(eq(assetUsages.assetId, a));
    expect(await usesOf(a)).toEqual([]);
    await recountAssetUsages(t.db, t.services, t.workspaceId);
    expect(await usesOf(a)).toEqual(["sections.cards.image"]);
  });
});

describe("taking a page off the site", () => {
  let writer: CommandCtx;
  beforeAll(async () => {
    const [role] = await t.db.insert(roles).values({ workspaceId: t.workspaceId, name: "Writer" }).returning();
    await t.db.insert(permissions).values(["create", "read", "update", "transition"].map((action) => ({ workspaceId: t.workspaceId, roleId: role!.id, action, subject: "content:*" })) as never);
    const [u] = await t.db.insert(users).values({ username: `writer-${Date.now()}`, name: "Writer", passwordHash: "x" } as never).returning();
    await t.db.insert(userRoles).values({ userId: u!.id, roleId: role!.id, workspaceId: t.workspaceId });
    writer = { ...t.ctx, actor: { type: ActorType.Human, id: u!.id, label: "Writer" }, services: { ...t.services, authorize: rbacAuthorize } };
  });

  it("needs the right to publish — by schedule and by hand; the refusal is on record", async () => {
    const id = await page([]);
    await publishEntry(t.ctx, "ud_page", id);
    const runAt = new Date(Date.now() + 3_600_000).toISOString();
    await expect(entryScheduleSet.run({ typeUid: "ud_page", entryId: id, action: "unpublish", runAt }, writer)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(entryTransition.run({ typeUid: "ud_page", id, to: EntryStatus.Draft }, writer)).rejects.toBeInstanceOf(ForbiddenError);
    const denied = await t.db.select().from(auditLog).where(and(eq(auditLog.action, "entry.transition.denied"), eq(auditLog.actorId, writer.actor.id!)));
    expect(denied).toHaveLength(1);
    // the same person still writes on: saved changes do not touch the site
    await entryUpdate.run({ typeUid: "ud_page", id, values: { title: "Next" } }, writer);
    await entryTransition.run({ typeUid: "ud_page", id, to: EntryStatus.Draft }, t.ctx);
  });
});

describe("what is wrong, in words", () => {
  it("too few items: one line, at the field", async () => {
    const d = await refused(page([{ __component: "ud.quote", quote: "ok" }, { __component: "ud.cards", cards: [{ image: null }] }]));
    expect(d.issues).toEqual(["sections[1].cards: needs at least 2 items — it has 1"]);
    expect(d.fields).toEqual([{ path: "sections[1].cards", label: "Sections 2 (Card list) › Cards", message: "needs at least 2 items — it has 1" }]);
  });
  it("a bad web address: one line", async () => {
    const d = await refused(page([{ __component: "ud.link", url: "www example" }]));
    expect(d.issues).toEqual(["sections[0].url: is not a web address — it starts with http:// or https:// and has no spaces"]);
  });
  it("several problems, an unknown field, a component that is not allowed", async () => {
    const d = await refused(page([{ __component: "ud.link", url: "x", note: 3 }, { __component: "ud.link", nope: 1 }, { __component: "ud.card" }]));
    expect(d.issues.sort()).toEqual([
      "sections[0].note: must be text",
      "sections[0].url: is not a web address — it starts with http:// or https:// and has no spaces",
      "sections[1].nope: is not a field of this type",
      "sections[2]: 'ud.card' cannot be used here",
    ]);
  });
  it("an AI service that cannot be reached is not told as 'fetch failed'", () => {
    const e = aiProviderError(new TypeError("fetch failed"));
    expect(e).toMatchObject({ code: "AI_PROVIDER_ERROR", statusCode: 502, details: { reason: "fetch failed" } });
    expect(e.message).toMatch(/did not answer/);
    expect(aiProviderError(new Error("the model is busy")).message).toMatch(/answered with an error.*\(the model is busy\)$/);
    expect(aiProviderError(new Error('400 {"error":{"type":"x"}}')).message).not.toContain("{");
  });
});

describe("replacing a file", () => {
  it("keeps the id, uses, folder and alt; keeps the old file until the next replacement", async () => {
    const id = await upload("old.png");
    await t.db.update(assets).set({ alt: "A product" }).where(eq(assets.id, id));
    await page([{ __component: "ud.cards", cards: [{ image: id }, { image: id }] }]);
    const key = async () => (await assetGet.run({ id }, t.ctx)).storageKey;
    const k1 = await key();
    const second = await send("new.png");
    const out = await assetReplaceFile.run({ id, uploadId: second.id }, t.ctx);
    expect(out).toMatchObject({ id, filename: "new.png", alt: "A product", status: "ready", width: 1, replaced: { filename: "old.png" } });
    expect(await usesOf(id)).toEqual(["sections.cards.image"]);
    expect(await t.db.select().from(assets).where(eq(assets.id, second.id))).toHaveLength(0);
    const has = async (k: string) => (await t.services.storage.adapter.head(k)) !== null;
    const k2 = await key();
    expect(k2).not.toBe(k1);
    expect(await has(k1)).toBe(true);
    await assetReplaceFile.run({ id, uploadId: (await send("third.png")).id }, t.ctx);
    expect([await has(k1), await has(k2)]).toEqual([false, true]);
  });
  it("refuses another kind of file, and an upload that is already an asset", async () => {
    const id = await upload();
    await expect(assetReplaceFile.run({ id, uploadId: (await send("a.pdf", "application/pdf")).id }, t.ctx)).rejects.toThrow(/same kind/);
    await expect(assetReplaceFile.run({ id, uploadId: await upload() }, t.ctx)).rejects.toThrow(/not been confirmed/);
    expect([sameKind("image/png", "image/webp"), sameKind("application/pdf", "application/zip"), sameKind("video/mp4", "image/png")]).toEqual([true, false, false]);
  });
});
