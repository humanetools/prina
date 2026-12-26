/**
 * hikirobot QA requests 1 and 16 (2026-12): an enumeration's default, and a field marked as filled by an
 * integration (a flag in the schema — the admin shows it read-only; the API writes it as any field).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { contentTypeCreate, contentTypeGet, contentTypeUpdate } from "../src/modules/content-type/commands.js";
import { componentCreate } from "../src/modules/content-type/component-commands.js";
import { entryCreate, entryUpdate } from "../src/modules/entry/commands.js";
import { setupTestContext, type TestContext } from "./helpers.js";

let t: TestContext;
beforeAll(async () => {
  t = await setupTestContext();
  await componentCreate.run({ uid: "fd.banner", name: "Banner", definition: { fields: [{ name: "theme", type: "enum", options: ["white", "black"], default: "white" }, { name: "title", type: "text" }] } }, t.ctx);
  await contentTypeCreate.run(
    {
      uid: "fd_page",
      name: "Page",
      definition: {
        displayField: "title",
        fields: [
          { name: "title", type: "text" },
          { name: "layout", type: "enum", options: ["wide", "narrow"], default: "wide" },
          { name: "align", type: "enum", options: ["left", "right"] },
          { name: "price", type: "number", managed: true, managedBy: "PIS" },
          { name: "sections", type: "dynamic_zone", components: ["fd.banner"] },
        ],
      },
    },
    t.ctx,
  );
});
afterAll(async () => {
  await t.cleanup();
});

describe("an enumeration's default", () => {
  it("must be one of the options", async () => {
    await expect(
      contentTypeCreate.run({ uid: "fd_bad", name: "Bad", definition: { fields: [{ name: "x", type: "enum", options: ["a", "b"], default: "c" }] } }, t.ctx),
    ).rejects.toMatchObject({ details: { issues: [expect.stringMatching(/default: The default must be one of the options/)] } });
  });

  it("fills a new entry — and each block in it — where no value was given", async () => {
    const { entry } = await entryCreate.run({ typeUid: "fd_page", values: { title: "A", sections: [{ __component: "fd.banner", title: "One" }, { __component: "fd.banner", theme: "black" }] } }, t.ctx);
    const v = entry.values as { layout: string; align?: string; sections: Array<{ theme: string }> };
    expect(v.layout).toBe("wide");
    expect(v.align).toBeUndefined(); // no default → stays unset
    expect(v.sections.map((s) => s.theme)).toEqual(["white", "black"]);
  });

  it("an explicit null stays empty; a later update does not bring the default back", async () => {
    const { entry } = await entryCreate.run({ typeUid: "fd_page", values: { title: "B", layout: null } }, t.ctx);
    expect((entry.values as { layout: unknown }).layout).toBeNull();
    const updated = await entryUpdate.run({ typeUid: "fd_page", id: entry.id, values: { title: "B2" } }, t.ctx);
    expect((updated.entry.values as { layout: unknown }).layout).toBeNull();
  });
});

describe("a field filled by an integration", () => {
  it("is a flag in the schema that API consumers can read; values are written as for any field", async () => {
    const type = await contentTypeGet.run({ uid: "fd_page" }, t.ctx);
    expect(type.definition.fields.find((f) => f.name === "price")).toMatchObject({ managed: true, managedBy: "PIS" });
    const { entry } = await entryCreate.run({ typeUid: "fd_page", values: { title: "C", price: 1200 } }, t.ctx);
    expect((entry.values as { price: number }).price).toBe(1200);
    // the flag can be switched off again — the stored values stay
    const def = type.definition;
    await contentTypeUpdate.run({ uid: "fd_page", definition: { ...def, fields: def.fields.map((f) => (f.name === "price" ? { name: "price", type: "number" } : f)) } }, t.ctx);
    expect((await contentTypeGet.run({ uid: "fd_page" }, t.ctx)).definition.fields.find((f) => f.name === "price")).not.toHaveProperty("managed");
  });
});
