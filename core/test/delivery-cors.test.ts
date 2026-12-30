/**
 * 85-IMPL — which other origins may read /delivery/* from a browser: any (the default), none, or a list.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { createDb } from "../src/db/client.js";
import { loadEnv } from "../src/env.js";
import { setupTestContext, type TestContext } from "./helpers.js";

let t: TestContext;
const apps: FastifyInstance[] = [];
const appWith = (DELIVERY_CORS_ORIGINS?: string): FastifyInstance => {
  const { db } = createDb(process.env.TEST_DATABASE_URL!);
  const app = buildApp({ env: { LOG_LEVEL: "error", NODE_ENV: "test", ADMIN_DIST_PATH: undefined, S3_REGION: "us-east-1", ...(DELIVERY_CORS_ORIGINS !== undefined ? { DELIVERY_CORS_ORIGINS } : {}) }, db, services: t.services });
  apps.push(app);
  return app;
};
// embed.js is always there — no workspace or content needed
const get = (app: FastifyInstance, origin?: string, path = "/delivery/embed.js") =>
  app.inject({ method: "GET", url: path, headers: origin ? { origin } : {} });

beforeAll(async () => {
  t = await setupTestContext();
});
afterAll(async () => {
  for (const app of apps) await app.close();
  await t.cleanup();
});

describe("unset — as it always was", () => {
  it("any origin: Access-Control-Allow-Origin: *", async () => {
    const app = appWith();
    for (const origin of [undefined, "https://evil.example"]) {
      const res = await get(app, origin);
      expect(res.statusCode).toBe(200);
      expect(res.headers["access-control-allow-origin"]).toBe("*");
      expect(res.headers.vary).toBe("Authorization");
    }
    expect((await get(appWith("*"), "https://evil.example")).headers["access-control-allow-origin"]).toBe("*");
  });
});

describe("off — a site that relays delivery on its own address", () => {
  it("no origin is allowed: the header is not sent, the content is served as before", async () => {
    const app = appWith("off");
    for (const origin of [undefined, "https://evil.example", "https://www.example.com"]) {
      const res = await get(app, origin);
      expect(res.statusCode).toBe(200);
      expect(res.headers).not.toHaveProperty("access-control-allow-origin");
      expect(res.headers.vary).toBe("Authorization");
    }
    // …on every delivery path, an error answer too
    expect((await get(app, "https://evil.example", "/delivery/no_such_type")).headers).not.toHaveProperty("access-control-allow-origin");
    expect((await get(appWith("OFF"), "https://evil.example")).headers).not.toHaveProperty("access-control-allow-origin");
  });
});

describe("a list — only those origins", () => {
  it("an origin on the list gets itself back; any other gets nothing; a cache is told the answer depends on the origin", async () => {
    const app = appWith("https://www.example.com, https://m.example.com/");
    const listed = await get(app, "https://www.example.com");
    expect(listed.headers["access-control-allow-origin"]).toBe("https://www.example.com");
    expect(listed.headers.vary).toBe("Authorization, Origin");
    expect((await get(app, "https://M.example.com")).headers["access-control-allow-origin"]).toBe("https://M.example.com");
    for (const origin of ["https://evil.example", "https://www.example.com.evil.example", "http://www.example.com", undefined]) {
      const res = await get(app, origin);
      expect(res.statusCode).toBe(200);
      expect(res.headers, String(origin)).not.toHaveProperty("access-control-allow-origin");
      expect(res.headers.vary).toBe("Authorization, Origin");
    }
  });
  it("the admin API is not opened by it", async () => {
    const res = await appWith("https://www.example.com").inject({ method: "GET", url: "/api/health", headers: { origin: "https://www.example.com" } });
    expect(res.headers).not.toHaveProperty("access-control-allow-origin");
  });
});

describe("the value is checked when the server starts", () => {
  const base = { DATABASE_URL: "postgres://u:p@localhost:5432/db" };
  it("off, *, a list of origins, or nothing", () => {
    for (const v of ["off", "*", "https://www.example.com", "https://a.example.com,http://localhost:3000", ""]) {
      expect(() => loadEnv({ ...base, DELIVERY_CORS_ORIGINS: v } as NodeJS.ProcessEnv), v).not.toThrow();
    }
    expect(loadEnv({ ...base, DELIVERY_CORS_ORIGINS: "" } as NodeJS.ProcessEnv).DELIVERY_CORS_ORIGINS).toBeUndefined();
  });
  it("a value that is none of these stops the start — a misspelt list must not pass for a closed one", () => {
    // loadEnv reports and exits; the test runner turns the exit into a throw
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never);
    for (const v of ["www.example.com", "https://www.example.com/path", "none", "https://a.example.com;https://b.example.com", "https://a.example.com, "]) {
      expect(() => loadEnv({ ...base, DELIVERY_CORS_ORIGINS: v } as NodeJS.ProcessEnv), v).toThrow("exit 1");
    }
    expect(quiet.mock.calls.every((c) => String(c[0]).includes("DELIVERY_CORS_ORIGINS"))).toBe(true);
    quiet.mockRestore();
    exit.mockRestore();
  });
});
