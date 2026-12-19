/** What goes into an entry's search text — text inside blocks, JSON fields that opt in, what is left out — and rebuilding it */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { entries } from "../src/db/schema/index.js";
import { contentTypeCreate, contentTypeUpdate } from "../src/modules/content-type/commands.js";
import { componentCreate } from "../src/modules/content-type/component-commands.js";
import { entryCreate } from "../src/modules/entry/commands.js";
import { searchReindex } from "../src/modules/entry/reindex.js";
import { jsonSearchText } from "../src/modules/entry/validate.js";
import { setupTestContext, type TestContext } from "./helpers.js";

let t: TestContext;
const textOf = async (id: string) =>
  (await t.ctx.db.select({ s: entries.searchText }).from(entries).where(eq(entries.id, id)))[0]!.s ?? "";

const doc = (text: string) => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });

beforeAll(async () => {
  t = await setupTestContext();
  await componentCreate.run({
    uid: "st_text", name: "Text block",
    definition: { fields: [
      { name: "heading", type: "text" },
      { name: "body", type: "richtext" },
      { name: "link", type: "text", format: "url" },
      { name: "anchor", type: "uid" },
      { name: "image", type: "media" },
    ] },
  }, t.ctx);
  await componentCreate.run({
    uid: "st_code", name: "Raw code",
    definition: { fields: [{ name: "opt_html", type: "text", multiline: true }, { name: "secret_note", type: "text", searchable: false }] },
  }, t.ctx);
  await contentTypeCreate.run({
    uid: "st_product", name: "Product",
    definition: {
      displayField: "name",
      fields: [
        { name: "name", type: "text" },
        { name: "specs", type: "json" },
        { name: "hero", type: "component", component: "st_text" },
        { name: "sections", type: "dynamic_zone", components: ["st_text", "st_code"] },
      ],
    },
  }, t.ctx);
});
afterAll(async () => t.cleanup());

describe("search text", () => {
  it("writes out JSON as 'key: value' lines — nested keys joined, strings and numbers only", () => {
    expect(jsonSearchText({ Sensor: "IMX287", Interface: "CoaXPress", fps: 120, color: true, io: { trigger: "TTL" }, tags: ["mono", "global"] })).toBe(
      "Sensor: IMX287\nInterface: CoaXPress\nfps: 120\nio › trigger: TTL\ntags: mono\ntags: global",
    );
  });

  it("takes text from components and blocks, leaving out slugs, URLs, pasted code and fields switched off", async () => {
    const { entry } = await entryCreate.run({
      typeUid: "st_product",
      values: {
        name: "Camera",
        specs: { Sensor: "IMX287" },
        hero: { heading: "Fast shutter", body: doc("Global shutter sensor"), link: "https://example.com/x", anchor: "hero-anchor" },
        sections: [
          { __component: "st_text", heading: "Warranty", body: doc("Two years") },
          { __component: "st_code", opt_html: "<div class=\"x\">markup</div>", secret_note: "internal only" },
        ],
      },
    }, t.ctx);
    const text = await textOf(entry.id);
    for (const word of ["Camera", "Fast shutter", "Global shutter sensor", "Warranty", "Two years"]) expect(text).toContain(word);
    for (const noise of ["IMX287", "https://example.com/x", "hero-anchor", "markup", "internal only"]) expect(text).not.toContain(noise);
  });

  it("puts a JSON field in once it is searchable — reindex rebuilds existing entries without touching updatedAt", async () => {
    const { entry } = await entryCreate.run({ typeUid: "st_product", values: { name: "Lens", specs: { Mount: "C-mount", Focal: 25 } } }, t.ctx);
    expect(await textOf(entry.id)).not.toContain("C-mount");
    const [before] = await t.ctx.db.select({ u: entries.updatedAt }).from(entries).where(eq(entries.id, entry.id));

    await contentTypeUpdate.run({
      uid: "st_product",
      definition: {
        displayField: "name",
        fields: [
          { name: "name", type: "text" },
          { name: "specs", type: "json", searchable: true },
          { name: "hero", type: "component", component: "st_text" },
          { name: "sections", type: "dynamic_zone", components: ["st_text", "st_code"] },
        ],
      },
    }, t.ctx);
    const out = await searchReindex.run({ typeUid: "st_product" }, t.ctx);
    expect(out.scanned).toBeGreaterThanOrEqual(2);
    expect(out.changed).toBeGreaterThanOrEqual(2);
    const rebuilt = await textOf(entry.id);
    expect(rebuilt).toContain("Mount: C-mount");
    expect(rebuilt).toContain("Focal: 25");
    const [after] = await t.ctx.db.select({ u: entries.updatedAt }).from(entries).where(eq(entries.id, entry.id));
    expect(after!.u.getTime()).toBe(before!.u.getTime());
    // nothing left to change on a second run
    expect((await searchReindex.run({}, t.ctx)).changed).toBe(0);
  });
});
