/** clientGone — the signal fires when the HTTP caller disconnects, and not when the answer is sent */
import Fastify from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clientGone } from "../src/http/client-gone.js";

describe("clientGone", () => {
  const app = Fastify();
  const seen: Record<string, boolean> = {};
  let base = "";
  beforeAll(async () => {
    app.post("/slow", async (_req, reply) => {
      const signal = clientGone(reply);
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
        setTimeout(resolve, 3000).unref();
      });
      seen.slow = signal.aborted;
      return { ok: true };
    });
    app.post("/fast", async (_req, reply) => {
      const signal = clientGone(reply);
      setTimeout(() => (seen.fast = signal.aborted), 50);
      return { ok: true };
    });
    base = await app.listen({ port: 0, host: "127.0.0.1" });
  });
  afterAll(() => app.close());

  it("fires when the caller aborts while the work is running", async () => {
    const ac = new AbortController();
    const req = fetch(`${base}/slow`, { method: "POST", body: "{}", headers: { "content-type": "application/json" }, signal: ac.signal });
    await new Promise((r) => setTimeout(r, 100));
    ac.abort();
    await expect(req).rejects.toThrow();
    for (let i = 0; i < 100 && seen.slow === undefined; i++) await new Promise((r) => setTimeout(r, 10));
    expect(seen.slow).toBe(true);
  });

  it("does not fire for a request that was answered", async () => {
    const res = await fetch(`${base}/fast`, { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
    expect(res.status).toBe(200);
    await new Promise((r) => setTimeout(r, 120));
    expect(seen.fast).toBe(false);
  });
});
