// @vitest-environment jsdom
/** Settings › System › File storage (104-IMPL) — who sees it, saving, and what the check from the browser says */
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { FileStorage } from "./FileStorage";

const who = { admin: true };
vi.mock("../../auth/AuthProvider", () => ({ useAuth: () => ({ state: { status: "authed", me: { user: { isInstanceAdmin: who.admin } } } }) }));

const INTERNAL = "https://oss-ap-southeast-1-internal.aliyuncs.com";
const PUBLIC = "https://oss-ap-southeast-1.aliyuncs.com";

function stub(storage: () => Promise<Response>, arrived: boolean, configurable = true) {
  const calls: Array<{ url: string; method: string; body: unknown }> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" && init.body.startsWith("{") ? JSON.parse(init.body) as Record<string, unknown> : init?.body;
    calls.push({ url, method, body });
    const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { "content-type": "application/json" } });
    if (url.startsWith("https://media.")) return storage();
    if (url === "/api/storage-settings/check") return json({ id: "c1", upload: { url: "https://media.oss-ap-southeast-1.aliyuncs.com/prina-check/c1.txt?sig=1", method: "PUT", headers: { "content-type": "text/plain" } } });
    if (url === "/api/storage-settings/check/c1") return json({ arrived });
    if (url === "/api/storage-settings") return json({ configurable, serverEndpoint: INTERNAL, bucket: "media", publicEndpoint: method === "PUT" ? PUBLIC : null });
    throw new Error(`Unexpected fetch: ${url}`);
  }));
  return calls;
}
const show = () => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><FileStorage /></QueryClientProvider>);
const field = () => screen.findByLabelText<HTMLInputElement>("Address for browsers");

afterEach(() => { cleanup(); vi.unstubAllGlobals(); who.admin = true; });

describe("File storage", () => {
  it("shows the server's address beside the one for browsers, and saves what was typed", async () => {
    const calls = stub(async () => new Response(), true);
    show();
    fireEvent.change(await field(), { target: { value: "oss-ap-southeast-1.aliyuncs.com" } });
    expect(screen.getByDisplayValue(INTERNAL).hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect((await screen.findByRole("status")).textContent).toContain("Saved");
    expect(calls.find((c) => c.method === "PUT")!.body).toEqual({ publicEndpoint: "oss-ap-southeast-1.aliyuncs.com" });
    expect((await field()).value).toBe(PUBLIC);
  });

  it.each([
    ["works", async () => new Response(null, { status: 200 }), true, "Works"],
    ["does not open", async () => { throw new TypeError("Failed to fetch"); }, false, "could not send a file"],
    ["is closed to this site after the fact", async () => { throw new TypeError("Failed to fetch"); }, true, "CORS"],
    ["refuses", async () => new Response(null, { status: 403 }), false, "refused the file (403)"],
    ["is other storage", async () => new Response(null, { status: 200 }), false, "somewhere else"],
  ] as const)("the check says when the address %s, without saving", async (_n, storage, arrived, says) => {
    const calls = stub(storage as () => Promise<Response>, arrived);
    show();
    fireEvent.change(await field(), { target: { value: PUBLIC } });
    fireEvent.click(screen.getByRole("button", { name: "Check from this browser" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain(says));
    expect(calls.some((c) => c.url === "/api/storage-settings" && c.method === "PUT")).toBe(false);
    expect(calls.some((c) => c.url === "/api/storage-settings/check/c1")).toBe(true);
  });

  it("is not there for others, nor where there is nothing to set", async () => {
    who.admin = false;
    const calls = stub(async () => new Response(), true);
    show();
    expect(calls).toHaveLength(0);
    cleanup();
    who.admin = true;
    const more = stub(async () => new Response(), true, false);
    show();
    await waitFor(() => expect(more).toHaveLength(1));
    expect(screen.queryByText("File storage")).toBeNull();
  });
});
