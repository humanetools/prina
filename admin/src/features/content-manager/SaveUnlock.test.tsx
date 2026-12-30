// @vitest-environment jsdom
/** Save unlocks when the entry is saved and read again — not when every picture on the page has been */
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { ContentEditPage } from "./ContentEditPage";

vi.mock("../../auth/AuthProvider", () => ({ useAuth: () => ({ state: { status: "anon" } }) }));
vi.mock("../../hooks/usePermissions", async (orig) => ({ ...(await orig<object>()), usePermissions: () => ({ can: () => true, isLoading: false }) }));
// what stands beside the form asks for its own things — not what is looked at here
vi.mock("./ScheduleSection", () => ({ ScheduleSection: () => null }));
vi.mock("../../ee-loader", async (orig) => ({ ...(await orig<object>()), adminEe: null }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("a save does not read the page's files again, and shows the saved value", async () => {
  const PIC = "11111111-1111-4111-8111-111111111111";
  const type = { id: "t", uid: "page", name: "Page", kind: "collection", definition: { fields: [{ name: "title", label: "Title", type: "text" }, { name: "pic", label: "Pic", type: "media" }] }, options: {} };
  let title = "before", saved = false;
  const after: string[] = [];
  const entry = () => ({ id: "e1", documentId: "d1", locale: "en", status: "published", draftStatus: saved ? "draft" : null, values: { title, pic: PIC }, seo: null, parentEntryId: null, updatedAt: "2026-12-30T00:00:00Z", createdAt: "2026-12-30T00:00:00Z" });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input), json = (v: unknown) => new Response(JSON.stringify(v), { headers: { "content-type": "application/json" } });
    if (init?.method === "PUT") { title = (JSON.parse(String(init.body)) as { values: { title: string } }).values.title; saved = true; return json({ entry: entry() }); }
    if (saved) after.push(url);
    if (/\/api\/assets\//.test(url)) return json({ id: PIC, filename: "a.png", mime: "image/png", usages: [], taxonomies: [], metadata: {} });
    // the list around the entry never answers: the button must not wait for it either
    if (saved && /\/document\//.test(url)) return new Promise<Response>(() => {});
    if (/\/api\/content\/page\/e1$/.test(url)) return json({ entry: entry(), effectiveValues: entry().values, completeness: { missing: [], score: 1 }, advisories: [], variants: [], overriddenFields: null, taxonomies: [] });
    if (/\/api\/content-types/.test(url) && !/folder/.test(url)) return json([type]);
    return json([]);
  });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={qc}><MemoryRouter initialEntries={["/content/page/e1"]}><Routes><Route path="/content/:typeUid/:id" element={<ContentEditPage mode="edit" />} /></Routes></MemoryRouter></QueryClientProvider>);
  const box = await waitFor(() => screen.getByDisplayValue("before"));
  await screen.findAllByText(/a\.png/);
  fireEvent.change(box, { target: { value: "after" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(saved).toBe(true));
  await waitFor(() => expect(screen.getByRole("button", { name: "Save" })).toBeTruthy());
  expect(screen.queryByText("Saving…")).toBeNull();
  expect(screen.getByDisplayValue("after")).toBeTruthy();
  expect(after.some((u) => /\/api\/content\/page\/e1$/.test(u))).toBe(true);
  expect(after.filter((u) => /\/api\/assets/.test(u))).toEqual([]);
  // out of date all the same: read again where they are next opened
  expect(qc.getQueryState(["asset", PIC])?.isInvalidated).toBe(true);
});
