/** Responsive images in rendered HTML — srcset from the stored width, default sizes, what is left alone */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assets } from "../src/db/schema/index.js";
import { addImageSrcsets, DEFAULT_SIZES, srcsetFor } from "../src/modules/delivery/srcset.js";
import { setupTestContext, type TestContext } from "./helpers.js";

let t: TestContext;
const ids = { photo: "", small: "", svg: "", unknown: "" };

const add = async (mime: string, width: number | null) => {
  const [row] = await t.ctx.db
    .insert(assets)
    .values({ workspaceId: t.ctx.workspaceId, filename: "f", mime, size: 1, width, height: width, storageKey: `k/${Math.random()}` })
    .returning({ id: assets.id });
  return row!.id;
};

beforeAll(async () => {
  t = await setupTestContext();
  ids.photo = await add("image/jpeg", 3000);
  ids.small = await add("image/png", 700);
  ids.svg = await add("image/svg+xml", 500);
  ids.unknown = await add("image/webp", null);
});
afterAll(async () => t.cleanup());

const img = (id: string, rest = "") => `<img src="/delivery/assets/${id}?w=1600"${rest}>`;
const render = (html: string) => addImageSrcsets(t.ctx.db, t.ctx.workspaceId, html);

describe("srcset for rendered images", () => {
  it("offers every served width up to the image's own, the last described by its real width", () => {
    expect(srcsetFor("x", 700)).toBe("/delivery/assets/x?w=320 320w, /delivery/assets/x?w=480 480w, /delivery/assets/x?w=640 640w, /delivery/assets/x?w=800 700w");
    expect(srcsetFor("x", 3000).split(", ").at(-1)).toBe("/delivery/assets/x?w=2560 2560w");
    expect(srcsetFor("x", null).split(", ")).toHaveLength(9);
  });

  it("adds srcset and the default sizes to a rendered image, keeping src as the fallback", async () => {
    const out = await render(`<p>${img(ids.photo, ' alt="a"')}</p>`);
    expect(out).toContain(`src="/delivery/assets/${ids.photo}?w=1600" srcset="/delivery/assets/${ids.photo}?w=320 320w,`);
    expect(out).toContain(`sizes="${DEFAULT_SIZES}"`);
    expect(out).toContain(' alt="a">');
    const small = await render(img(ids.small));
    expect(small).toContain(`?w=800 700w"`);
    expect(small).not.toContain("?w=1024");
  });

  it("keeps the sizes the markup wrote, and an image that already has a srcset", async () => {
    const out = await render(img(ids.photo, ' sizes="(min-width: 1024px) 33vw, 100vw"'));
    expect(out).toContain("srcset=");
    expect(out).toContain('sizes="(min-width: 1024px) 33vw, 100vw"');
    expect(out).not.toContain(DEFAULT_SIZES);
    const own = img(ids.photo, ' srcset="/x 1x"');
    expect(await render(own)).toBe(own);
  });

  it("leaves svg, explicit widths, originals and other workspaces' assets alone", async () => {
    for (const html of [
      img(ids.svg),
      `<img src="/delivery/assets/${ids.photo}?w=800">`,
      `<img src="/delivery/assets/${ids.photo}">`,
      `<img src="/delivery/assets/${ids.photo}?original=1">`,
      img("00000000-0000-4000-8000-000000000000"),
    ]) {
      expect(await render(html)).toBe(html);
    }
    // width unknown: every served width
    expect((await render(img(ids.unknown))).match(/\d+w/g)).toHaveLength(9);
  });
});
