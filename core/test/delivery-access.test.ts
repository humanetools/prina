/**
 * Who may read the delivery plane (79-IMPL): published content is public unless the workspace or a type asks
 * for a delivery token. The last block is the leak test — every public route, called without a token, must
 * not show protected content anywhere. A route added later is covered without being listed here.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { McpPlane } from "@prina/shared";
import { buildApp } from "../src/app.js";
import { createDb } from "../src/db/client.js";
import { contentTypeCreate, contentTypeUpdate } from "../src/modules/content-type/commands.js";
import { issueDraftToken } from "../src/modules/delivery/token.js";
import { entryCreate } from "../src/modules/entry/commands.js";
import { entrySetTaxonomies } from "../src/modules/entry/document-commands.js";
import { entrySetSeo } from "../src/modules/entry/seo.js";
import { localeCreate } from "../src/modules/locale/commands.js";
import { mcpTokenCreate } from "../src/modules/mcp/tokens.js";
import { taxonomyCreate, taxonomyNodeCreate } from "../src/modules/taxonomy/commands.js";
import { workspaceUpdateSettings } from "../src/modules/workspace/commands.js";
import { publishEntry, setupTestContext, type TestContext } from "./helpers.js";

let t: TestContext;
let other: TestContext;
let app: FastifyInstance;
let ws: string;
const tok = { all: "", en: "", otherWorkspace: "", draft: "" };
const id = { open: "", secret: "", secretDe: "", files: "", node: "" };

/** Text that only protected entries hold — it must never show in an answer to an anonymous request */
const MARKERS = ["ZZ-SECRET-BODY-7731", "ZZ-SECRET-TITLE", "zz-secret-slug", "ZZ-SECRET-NOTES", "ZZ-GEHEIM-TITEL"];

const get = (url: string, token?: string) =>
  app.inject({ method: "GET", url, headers: token ? { authorization: `Bearer ${token}` } : {} });
const d = (path: string, query = "") => `/delivery/${path}?ws=${ws}${query ? `&${query}` : ""}`;
const setWorkspaceAccess = (access: "public" | "token") => workspaceUpdateSettings.run({ settings: { delivery: { access }, seo: { siteBaseUrl: "https://site.example" } } }, t.ctx);

beforeAll(async () => {
  t = await setupTestContext();
  other = await setupTestContext();
  ws = t.workspaceSlug;
  const { db } = createDb(process.env.TEST_DATABASE_URL!);
  app = buildApp({ env: { LOG_LEVEL: "error", NODE_ENV: "test", ADMIN_DIST_PATH: undefined, S3_REGION: "us-east-1" } as Parameters<typeof buildApp>[0]["env"], db, services: t.services });
  await app.ready();
  await localeCreate.run({ code: "en", name: "English", isDefault: true }, t.ctx);
  await localeCreate.run({ code: "de", name: "German" }, t.ctx);
  await workspaceUpdateSettings.run({ settings: { seo: { siteBaseUrl: "https://site.example" } } }, t.ctx);

  const seo = (urlPattern: string) => ({ enabled: true, urlPattern, sitemap: { include: true } });
  // members-only articles: the type asks for a token
  await contentTypeCreate.run(
    {
      uid: "da_secret",
      name: "Members article",
      schemaOrgType: "Article",
      options: { seo: seo("/members/{slug}"), delivery: { access: "token" } },
      definition: {
        displayField: "title",
        fields: [
          { name: "title", type: "text", required: true },
          { name: "slug", type: "text" },
          { name: "body", type: "text" },
          // points at a public post and writes the inverse edge onto it (JSON-LD of the post)
          { name: "about", type: "relation", target: "da_open", relationKind: "manyToOne", predicate: "about", inversePredicate: "subjectOf", writeInverse: true },
        ],
      },
    },
    t.ctx,
  );
  // a public type that links to a members article
  await contentTypeCreate.run(
    {
      uid: "da_open",
      name: "Post",
      schemaOrgType: "Article",
      options: { seo: seo("/posts/{slug}") },
      definition: {
        displayField: "title",
        fields: [
          { name: "title", type: "text", required: true },
          { name: "slug", type: "text" },
          { name: "more", type: "relation", target: "da_secret", relationKind: "manyToOne" },
        ],
      },
    },
    t.ctx,
  );
  // a protected single type with a text field (served as a file)
  await contentTypeCreate.run(
    { uid: "da_files", kind: "single", name: "Internal notes", options: { delivery: { access: "token" } }, definition: { fields: [{ name: "notes", type: "text" }] } },
    t.ctx,
  );

  const make = async (typeUid: string, locale: string, values: Record<string, unknown>, documentId?: string) => {
    const { entry } = await entryCreate.run({ typeUid, locale, values, ...(documentId ? { documentId } : {}) }, t.ctx);
    await publishEntry(t.ctx, typeUid, entry.id);
    return entry;
  };
  const open = await make("da_open", "en", { title: "Public post", slug: "public-post" });
  id.open = open.id;
  const secret = await make("da_secret", "en", { title: "ZZ-SECRET-TITLE", slug: "zz-secret-slug", body: "ZZ-SECRET-BODY-7731", about: open.id });
  id.secret = secret.id;
  id.secretDe = (await make("da_secret", "de", { title: "ZZ-GEHEIM-TITEL", slug: "zz-secret-slug", body: "ZZ-SECRET-BODY-7731" }, secret.documentId)).id;
  id.files = (await make("da_files", "en", { notes: "ZZ-SECRET-NOTES" })).id;
  // the public post now links to the members article
  const { entryUpdate } = await import("../src/modules/entry/commands.js");
  await entryUpdate.run({ typeUid: "da_open", id: open.id, values: { more: secret.id } }, t.ctx);
  await publishEntry(t.ctx, "da_open", open.id);

  await taxonomyCreate.run({ uid: "da_topics", name: "Topics" }, t.ctx);
  id.node = (await taxonomyNodeCreate.run({ taxonomyUid: "da_topics", name: "News", slug: "news", parentId: null, entryComponentUid: null }, t.ctx)).id;
  await entrySetTaxonomies.run({ typeUid: "da_secret", id: id.secret, attachments: [{ nodeId: id.node }] }, t.ctx);
  await entrySetTaxonomies.run({ typeUid: "da_open", id: id.open, attachments: [{ nodeId: id.node }] }, t.ctx);

  tok.all = (await mcpTokenCreate.run({ name: "da-site", plane: McpPlane.Delivery }, t.ctx)).token;
  tok.en = (await mcpTokenCreate.run({ name: "da-site-en", plane: McpPlane.Delivery, localeScope: "en" }, t.ctx)).token;
  tok.otherWorkspace = (await mcpTokenCreate.run({ name: "da-elsewhere", plane: McpPlane.Delivery }, other.ctx)).token;
  tok.draft = (await issueDraftToken(t.db, ws, 1)).token;
});
afterAll(async () => {
  await app.close();
  await other.cleanup();
  await t.cleanup();
});

describe("a type that asks for a token", () => {
  it("answers 401 to an anonymous request and opens with a delivery token of the workspace", async () => {
    for (const url of [d("da_secret"), d(`da_secret/${id.secret}`), d(`da_secret/${id.secret}`, "format=jsonld"), d("da_files/notes.txt")]) {
      const res = await get(url);
      expect(res.statusCode, url).toBe(401);
      expect(res.json().error.code).toBe("DELIVERY_TOKEN_REQUIRED");
      expect(res.headers["www-authenticate"]).toContain("Bearer");
      expect(res.headers["cache-control"]).toBe("no-store");
    }
    const list = await get(d("da_secret"), tok.all);
    expect(list.statusCode).toBe(200);
    expect(list.json().items.map((i: { id: string }) => i.id).sort()).toEqual([id.secret, id.secretDe].sort());
    // never in a shared cache, and a cache is told the answer depends on the token
    expect(list.headers["cache-control"]).toBe("private, no-store");
    expect(list.headers.vary).toContain("Authorization");
    expect((await get(d(`da_secret/${id.secret}`), tok.all)).json().values.body).toBe("ZZ-SECRET-BODY-7731");
    expect((await get(d("da_files/notes.txt"), tok.all)).body).toBe("ZZ-SECRET-NOTES");
  });

  it("is not opened by a wrong token, a token of another workspace, or a token in the address", async () => {
    expect((await get(d("da_secret"), "pmt_not-a-token")).statusCode).toBe(401);
    expect((await get(d("da_secret"), tok.otherWorkspace)).statusCode).toBe(401);
    expect((await get(d("da_secret", `token=${tok.all}&access_token=${tok.all}`))).statusCode).toBe(401);
  });

  it("a draft token reads it too; a token held to one language reads only that language", async () => {
    expect((await get(d("da_secret", `draft=${tok.draft}`))).statusCode).toBe(200);
    const en = await get(d("da_secret"), tok.en);
    expect(en.json().items.map((i: { id: string }) => i.id)).toEqual([id.secret]);
    expect((await get(d(`da_secret/${id.secretDe}`), tok.en)).statusCode).toBe(404);
    expect((await get(d(`da_secret/${id.secret}`), tok.en)).statusCode).toBe(200);
  });

  it("leaves public types as they were", async () => {
    const res = await get(d("da_open"));
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toContain("public");
    expect(res.json().items).toHaveLength(1);
  });

  it("does not ride out on a public entry: relation targets, inverse edges, JSON-LD", async () => {
    const anon = (await get(d(`da_open/${id.open}`, "populate=1"))).json();
    expect(JSON.stringify(anon)).not.toContain("ZZ-SECRET");
    const withToken = (await get(d(`da_open/${id.open}`, "populate=1"), tok.all)).json();
    expect(withToken.values.more).toMatchObject({ id: id.secret, display: "ZZ-SECRET-TITLE" });
    // the post's JSON-LD carries what points at it (subjectOf) — only for a reader of the members type
    expect((await get(d(`da_open/${id.open}`, "format=jsonld"))).body).not.toContain("ZZ-SECRET");
    expect((await get(d(`da_open/${id.open}`, "format=jsonld"), tok.all)).body).toContain("ZZ-SECRET-TITLE");
  });

  it("stays out of search, path resolution and taxonomy listings for an anonymous request", async () => {
    expect((await get(d("search", "q=ZZ-SECRET-BODY-7731"))).json().hits).toEqual([]);
    expect((await get(d("search", "q=ZZ-SECRET-BODY-7731"), tok.all)).json().hits.length).toBeGreaterThan(0);
    expect((await get(d("resolve", "path=/members/zz-secret-slug"))).statusCode).toBe(404);
    expect((await get(d("resolve", "path=/members/zz-secret-slug"), tok.all)).json()).toMatchObject({ id: id.secret });
    expect((await get(d("resolve", "path=/posts/public-post"))).json()).toMatchObject({ id: id.open });
    // asking for the protected type by taxonomy is still asking for the protected type
    expect((await get(d("da_secret", "taxonomy=da_topics:news"))).statusCode).toBe(401);
    expect((await get(d("da_open", "taxonomy=da_topics:news"))).json().items).toHaveLength(1);
  });

  it("is never in sitemap.xml or llms.txt — not with a token either", async () => {
    for (const token of [undefined, tok.all]) {
      const sitemap = (await get(d("sitemap.xml"), token)).body;
      expect(sitemap).toContain("https://site.example/posts/public-post");
      expect(sitemap).not.toContain("/members/");
      const llms = (await get(d("llms.txt"), token)).body;
      expect(llms).toContain("Public post");
      expect(llms).not.toContain("ZZ-SECRET");
    }
  });

  it("can ask to be listed: sitemap.xml and llms.txt then name its pages — address and title — and nothing else opens", async () => {
    await contentTypeUpdate.run({ uid: "da_secret", options: { delivery: { access: "token", listed: true } } }, t.ctx);
    try {
      for (const token of [undefined, tok.all]) {
        const sitemap = (await get(d("sitemap.xml"), token)).body;
        expect(sitemap).toContain("https://site.example/members/zz-secret-slug");
        const llms = (await get(d("llms.txt"), token)).body;
        expect(llms).toContain("[ZZ-SECRET-TITLE](https://site.example/members/zz-secret-slug)");
        // the page is named; what the entry holds and where the API has it are not
        expect(llms).not.toContain("ZZ-SECRET-BODY");
        expect(llms).not.toContain("/delivery/da_secret");
        expect(sitemap).not.toContain("ZZ-SECRET-BODY");
      }
      // the type itself is as closed as before
      expect((await get(d("da_secret"))).statusCode).toBe(401);
      expect((await get(d(`da_secret/${id.secret}`))).statusCode).toBe(401);
      expect((await get(d("search", "q=ZZ-SECRET-BODY-7731"))).json().hits).toEqual([]);
      expect((await get(d("resolve", "path=/members/zz-secret-slug"))).statusCode).toBe(404);
      expect((await get(d("graphql/schema"))).body).not.toContain("DaSecret");
    } finally {
      await workspaceUpdateSettings.run({ settings: { seo: { siteBaseUrl: "https://site.example" } } }, t.ctx);
      await contentTypeUpdate.run({ uid: "da_secret", options: { delivery: { access: "token" } } }, t.ctx);
    }
    expect((await get(d("llms.txt"))).body).not.toContain("ZZ-SECRET");
    expect((await get(d("sitemap.xml"))).body).not.toContain("/members/");
  });

  it("a listed type whose pages the site addresses itself: the entry's canonical is the address, a named field the description", async () => {
    // no urlPattern — Prina cannot make the address; each entry says where its page is
    await contentTypeUpdate.run(
      { uid: "da_secret", options: { seo: { enabled: true, llms: { include: true, limit: 5000, summaryField: "slug" } }, delivery: { access: "token", listed: true } } },
      t.ctx,
    );
    // (the entry is live: its SEO record is saved as a change and goes out when it is published again)
    await entrySetSeo.run({ typeUid: "da_secret", id: id.secret, seo: { canonical: "https://site.example/en/catalog/a/b/zz-page" } }, t.ctx);
    await publishEntry(t.ctx, "da_secret", id.secret);
    try {
      const llms = (await get(d("llms.txt"))).body;
      expect(llms).toContain("- [ZZ-SECRET-TITLE](https://site.example/en/catalog/a/b/zz-page): zz-secret-slug");
      expect(llms).not.toContain("ZZ-SECRET-BODY");
      // with no pattern there is nothing for a path lookup to match, and the type is as closed as before
      expect((await get(d("resolve", "path=/en/catalog/a/b/zz-page"))).statusCode).toBe(404);
      expect((await get(d("resolve", "path=/en/catalog/a/b/zz-page"), tok.all)).statusCode).toBe(404);
      expect((await get(d(`da_secret/${id.secret}`))).statusCode).toBe(401);
    } finally {
      await entrySetSeo.run({ typeUid: "da_secret", id: id.secret, seo: null }, t.ctx);
      await publishEntry(t.ctx, "da_secret", id.secret);
      await contentTypeUpdate.run({ uid: "da_secret", options: { seo: { enabled: true, urlPattern: "/members/{slug}", sitemap: { include: true } }, delivery: { access: "token" } } }, t.ctx);
    }
  });

  it("is not in the GraphQL schema an anonymous request gets", async () => {
    const anon = (await get(d("graphql/schema"))).body;
    expect(anon).toContain("DaOpen");
    expect(anon).not.toContain("DaSecret");
    expect((await get(d("graphql/schema"), tok.all)).body).toContain("DaSecret");
    const q = (token?: string) =>
      app.inject({ method: "POST", url: d("graphql"), headers: token ? { authorization: `Bearer ${token}` } : {}, payload: { query: "{ __schema { types { name } } }" } });
    expect((await q()).body).not.toContain("DaSecret");
    expect((await q(tok.all)).body).toContain("DaSecret");
  });

  it("keeps a template's stylesheet reachable — it is not content", async () => {
    // no template was saved, so this is 404 — the point is that it is not 401
    expect((await get(d("templates/da_secret/v1/style.css"))).statusCode).not.toBe(401);
  });
});

describe("a workspace that asks for a token", () => {
  beforeAll(async () => void (await setWorkspaceAccess("token")));
  afterAll(async () => void (await setWorkspaceAccess("public")));

  it("closes every type and every workspace-wide answer to an anonymous request", async () => {
    for (const path of ["da_open", `da_open/${id.open}`, "search?q=post", "taxonomies", "taxonomies/da_topics", "sitemap.xml", "llms.txt", "graphql/schema", "resolve?path=/posts/public-post"]) {
      const [p, q] = path.split("?");
      const res = await get(d(p!, q));
      expect(res.statusCode, path).toBe(401);
    }
    expect((await app.inject({ method: "POST", url: d("graphql"), payload: { query: "{ __typename }" } })).statusCode).toBe(401);
    expect((await get(d("da_open"), tok.all)).statusCode).toBe(200);
    expect((await get(d("taxonomies"), tok.all)).statusCode).toBe(200);
  });

  it("still serves what is never content: robots.txt, embed.js, site.js", async () => {
    for (const path of ["robots.txt", "embed.js", "site.js"]) expect((await get(d(path))).statusCode, path).toBe(200);
  });

  it("lets a type say it is public all the same", async () => {
    await contentTypeUpdate.run({ uid: "da_open", options: { seo: { enabled: true, urlPattern: "/posts/{slug}", sitemap: { include: true } }, delivery: { access: "public" } } }, t.ctx);
    try {
      const res = await get(d("da_open"));
      expect(res.statusCode).toBe(200);
      expect(res.json().items).toHaveLength(1);
      // its link to a members article still does not carry the article out
      expect((await get(d(`da_open/${id.open}`, "populate=1"))).body).not.toContain("ZZ-SECRET");
    } finally {
      // options merge key by key: an empty object is how a type goes back to following the workspace
      await contentTypeUpdate.run({ uid: "da_open", options: { delivery: {} } }, t.ctx);
    }
    expect((await get(d("da_open"))).statusCode).toBe(401);
  });
});

describe("a workspace that asks for a token — and lists a type", () => {
  beforeAll(async () => void (await setWorkspaceAccess("token")));
  afterAll(async () => void (await setWorkspaceAccess("public")));

  it("answers an anonymous crawler with the listed type's pages only; without a listed type it stays closed", async () => {
    expect((await get(d("llms.txt"))).statusCode).toBe(401);
    await contentTypeUpdate.run({ uid: "da_open", options: { delivery: { listed: true } } }, t.ctx);
    try {
      const llms = await get(d("llms.txt"));
      expect(llms.statusCode).toBe(200);
      expect(llms.body).toContain("[Public post](https://site.example/posts/public-post)");
      expect(llms.body).not.toContain("ZZ-SECRET");
      const sitemap = await get(d("sitemap.xml"));
      expect(sitemap.statusCode).toBe(200);
      expect(sitemap.body).toContain("https://site.example/posts/public-post");
      expect(sitemap.body).not.toContain("/members/");
      // listing a type opens nothing else of the workspace
      expect((await get(d("da_open"))).statusCode).toBe(401);
      expect((await get(d("search", "q=post"))).statusCode).toBe(401);
    } finally {
      await contentTypeUpdate.run({ uid: "da_open", options: { delivery: {} } }, t.ctx);
    }
    expect((await get(d("llms.txt"))).statusCode).toBe(401);
  });
});

describe("the setting", () => {
  it("is refused when misspelt — a typo must not leave content public", async () => {
    await expect(workspaceUpdateSettings.run({ settings: { delivery: { access: "tokens" } } }, t.ctx)).rejects.toThrow(/settings\.delivery/);
    await expect(workspaceUpdateSettings.run({ settings: { delivery: { acces: "token" } } }, t.ctx)).rejects.toThrow(/settings\.delivery/);
    await expect(contentTypeUpdate.run({ uid: "da_open", options: { delivery: { access: "private" } } }, t.ctx)).rejects.toThrow();
    await expect(contentTypeUpdate.run({ uid: "da_open", options: { delivery: { access: "token", list: true } } }, t.ctx)).rejects.toThrow();
  });
});

describe("leak test — every public route, without a token", () => {
  /** addresses to try for one registered route: its parameters filled with what exists */
  function addresses(route: string): string[] {
    const fill = (typeUid: string, entryId: string) =>
      route
        .replace(":typeUid", typeUid)
        .replace(":id", entryId)
        .replace(":uid", "da_topics")
        .replace(":versionTag", "v1")
        .replace(":name", "da_secret")
        .replace(/:[A-Za-z]+/g, "x")
        .replace(/\*$/, "");
    const paths = new Set([
      fill("da_secret", id.secret),
      fill("da_secret", id.secretDe),
      fill("da_open", id.open),
      fill("da_files", "notes.txt"),
      fill("da_files", id.files),
    ]);
    const queries = [
      "",
      "populate=1",
      "populate=1&taxonomies=1",
      "format=html",
      "format=html&populate=1",
      "format=html&embed=1",
      "format=jsonld",
      "format=head",
      // search echoes the question back, so the questions are parts of the markers, not the markers
      "q=BODY-7731",
      "q=SECRET",
      "path=/members/zz-secret-slug",
      "path=/members/zz-secret-slug&locale=de",
      "taxonomy=da_topics:news&taxonomies=1&populate=1",
      "locale=de",
      `query=${encodeURIComponent("{ __schema { types { name fields { name } } } }")}`,
    ];
    return [...paths].flatMap((p) => queries.map((q) => `${p}?ws=${ws}${q ? `&${q}` : ""}`));
  }

  it("shows no protected content anywhere (type rule, then workspace rule)", async () => {
    // every GET route outside the management API and the admin app — whatever is registered when this runs
    const routes = [...new Set(app.routeTable.filter((r) => r.method === "GET" && !/^\/(api|admin|mcp)(\/|$)/.test(r.url)).map((r) => r.url))];
    expect(routes).toContain("/delivery/:typeUid/:id");
    expect(routes.length).toBeGreaterThan(15);
    const crawl = async (label: string) => {
      let called = 0;
      for (const route of routes) {
        for (const url of addresses(route)) {
          const res = await app.inject({ method: "GET", url });
          called++;
          for (const marker of MARKERS) {
            expect(res.body.includes(marker), `${label}: '${marker}' in the answer to ${url} (${res.statusCode})`).toBe(false);
          }
        }
      }
      return called;
    };
    expect(await crawl("type asks for a token")).toBeGreaterThan(500);
    await setWorkspaceAccess("token");
    try {
      await crawl("workspace asks for a token");
    } finally {
      await setWorkspaceAccess("public");
    }
    // the same crawl with a token does find it — the markers are real
    expect((await get(d(`da_secret/${id.secret}`), tok.all)).body).toContain("ZZ-SECRET-BODY-7731");
  }, 120_000);
});
