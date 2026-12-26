// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "./client";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const cut = () => { throw new TypeError("Failed to fetch"); };
let answers: Array<() => Response>;
const fetchMock = vi.fn(async (..._a: unknown[]) => answers.shift()!());
beforeEach(() => { vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 200 }); vi.stubGlobal("fetch", fetchMock); fetchMock.mockClear(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("a request the server did not answer", () => {
  it("reading and saving are sent again, and go through", async () => {
    answers = [cut, () => new Response("<html>Bad gateway", { status: 502 }), () => json(200, { ok: 1 })];
    expect(await api("/x", { method: "PUT", body: {} })).toEqual({ ok: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
  it("after three tries it says so — not 'Request failed'", async () => {
    answers = [cut, cut, cut];
    await expect(api("/x", { method: "PUT", body: {} })).rejects.toMatchObject({ status: 0, code: "NO_ANSWER", message: expect.stringMatching(/cut before an answer came.*nothing on this screen is lost/) });
  });
  it("creating is never sent twice", async () => {
    answers = [cut];
    await expect(api("/x", { method: "POST", body: {} })).rejects.toMatchObject({ code: "NO_ANSWER", message: expect.stringMatching(/check whether the change arrived/) });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it("a delete that had gone through is a success; one that finds nothing at first is not", async () => {
    const gone = () => json(404, { error: { code: "NOT_FOUND", message: "Not found" } });
    answers = [cut, gone];
    await expect(api("/x", { method: "DELETE" })).resolves.toEqual({});
    answers = [gone];
    await expect(api("/x", { method: "DELETE" })).rejects.toMatchObject({ status: 404 });
  });
  it("the server's own errors are not repeated, 502 included", async () => {
    answers = [() => json(502, { error: { code: "AI_PROVIDER_ERROR", message: "The AI service did not answer" } })];
    await expect(api("/x")).rejects.toMatchObject({ code: "AI_PROVIDER_ERROR" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
