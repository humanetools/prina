/**
 * 68-IMPL — `/delivery/assets/:id` serves a raster image through imgproxy (format by imgproxy's settings,
 * `?w=` scales down to a snapped width); svg, gif, other files and `?original=1` get the stored file.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { createDb } from "../src/db/client.js";
import { createImgproxySigner } from "../src/storage/imgproxy.js";
import { assetConfirmUpload, assetRequestUpload } from "../src/modules/asset/commands.js";
import { servedWidth, isConvertibleImage } from "../src/modules/delivery/served-image.js";
import { setupTestContext, type TestContext } from "./helpers.js";

const TINY_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');

let t: TestContext;
let app: FastifyInstance;
const ids: Record<string, string> = {};

async function upload(filename: string, mime: string, body: Buffer): Promise<string> {
  const { asset } = await assetRequestUpload.run({ filename, mime, size: body.length, folder: "/served" }, t.ctx);
  await t.services.storage.adapter.put(asset.storageKey, body, mime);
  return (await assetConfirmUpload.run({ id: asset.id }, t.ctx)).id;
}
const get = (path: string) => app.inject({ method: "GET", url: path });

beforeAll(async () => {
  t = await setupTestContext();
  const signer = createImgproxySigner({ baseUrl: "/img", keyHex: "943b421c9eb07c830af81030552c86009268de4e532ba2ee2eab8247c6da0881", saltHex: "520f986b998545b4785e0defbc4f3c1203f22de2374a3d53cb7a7fe9fea309c5", bucket: "b" });
  const { db } = createDb(process.env.TEST_DATABASE_URL!);
  app = buildApp({
    env: { LOG_LEVEL: "error", NODE_ENV: "test", ADMIN_DIST_PATH: undefined, S3_REGION: "us-east-1" } as Parameters<typeof buildApp>[0]["env"],
    db,
    services: { ...t.services, storage: { ...t.services.storage, imgproxy: signer } },
  });
  await app.ready();
  ids.png = await upload("photo.png", "image/png", TINY_PNG);
  ids.svg = await upload("logo.svg", "image/svg+xml", SVG);
});
afterAll(async () => {
  await app.close();
  await t.cleanup();
});

describe("which form an asset is served in", () => {
  it("snaps widths and tells convertible images apart", () => {
    expect(servedWidth(undefined)).toBe(0);
    expect(servedWidth("abc")).toBe(0);
    expect(servedWidth("700")).toBe(800);
    expect(servedWidth("1600")).toBe(1600);
    expect(servedWidth("99999")).toBe(2560);
    expect(isConvertibleImage("image/jpeg")).toBe(true);
    expect(isConvertibleImage("image/svg+xml")).toBe(false);
    expect(isConvertibleImage("image/gif")).toBe(false);
    expect(isConvertibleImage("application/pdf")).toBe(false);
  });

  it("sends a raster image to imgproxy — its size kept, or scaled to the snapped width", async () => {
    const plain = await get(`/delivery/assets/${ids.png}`);
    expect(plain.statusCode).toBe(302);
    expect(plain.headers.location).toMatch(/^\/img\/[^/]+\/rs:fit:0:0\//);
    const sized = await get(`/delivery/assets/${ids.png}?w=700`);
    expect(sized.headers.location).toMatch(/^\/img\/[^/]+\/rs:fit:800:0\//);
  });

  it("serves the stored file for ?original=1 and for svg", async () => {
    const original = await get(`/delivery/assets/${ids.png}?original=1`);
    expect(original.statusCode).toBe(200);
    expect(original.headers["content-type"]).toContain("image/png");
    const svg = await get(`/delivery/assets/${ids.svg}?w=800`);
    expect(svg.statusCode).toBe(200);
    expect(svg.headers["content-type"]).toContain("image/svg+xml");
  });
});
