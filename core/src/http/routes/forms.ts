/**
 * Public form submission (76-IMPL F2) — the one place the public plane writes content.
 *
 *   GET  /delivery/forms/:typeUid   what to draw: the visitor's fields and their rules
 *   POST /delivery/forms/:typeUid   send it — JSON, or a plain HTML form (urlencoded)
 *
 * No session, no token: anyone can call this. What keeps it in bounds —
 *   - only a form type whose settings say `enabled` answers; anything else is the same 404
 *   - a browser on another site is refused unless that site's origin is allowed (the response carries
 *     the delivery plane's open CORS header, so the check is made here, on the Origin the browser sent)
 *   - a per-minute limit per caller and a daily cap per form (the cap is counted in the database)
 *   - a small body, a honeypot field, and values picked field by field (modules/form/submit.ts)
 * The request's cookies are never read: an admin's browser gets no more than a stranger's.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { and, eq } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import type { Services } from "../../commands/context.js";
import { contentTypes } from "../../db/schema/index.js";
import { NotFoundError } from "../../lib/errors.js";
import { formKind } from "../../modules/content-type/kinds.js";
import { createRateLimiter } from "../../lib/rate-limit.js";
import { resolveWorkspace } from "../../modules/delivery/service.js";
import { formOptionsOf, originOfUrl, type FormOptions } from "../../modules/form/options.js";
import { formSubmissionsThisMonth, maxFormSubmissionsPerMonth } from "../../modules/form/limits.js";
import { HONEYPOT_FIELD, publicFormDefinition, storeSubmission, submissionsToday, SubmissionRejected } from "../../modules/form/submit.js";
import { resolveClientIp } from "../client-ip.js";

/** One submission is a few short fields — anything larger is not a form being filled in */
const BODY_LIMIT = 64 * 1024;
/** Submissions per minute from one address, per form */
const PER_MINUTE = 5;
/** …and from callers whose address cannot be told apart (behind a proxy that is not trusted to name them) */
const PER_MINUTE_UNKNOWN = 30;

const limiter = createRateLimiter();
export const resetFormRateLimitForTests = (): void => limiter.reset();

const esc = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** The page a plain HTML form lands on when its settings name no address of their own */
const page = (title: string, lines: string[]): string =>
  `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
  `<meta name="robots" content="noindex"><title>${esc(title)}</title>` +
  `<style>body{font:16px/1.6 system-ui,sans-serif;max-width:32rem;margin:18vh auto;padding:0 1.5rem;color:#1a1a1a}` +
  `h1{font-size:1.4rem;margin:0 0 .75rem}li{margin:.25rem 0}a{color:inherit}</style></head><body>` +
  `<h1>${esc(title)}</h1>${lines.join("")}<p><a href="javascript:history.back()">Go back</a></p></body></html>`;

/** urlencoded body → object; a repeated key (a group of checkboxes) becomes a list */
function parseUrlencoded(text: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const params = new URLSearchParams(text);
  for (const key of new Set(params.keys())) {
    const all = params.getAll(key);
    out[key] = all.length > 1 ? all : all[0];
  }
  return out;
}

/** Same host, default ports aside: `new URL(origin).host` drops :80/:443 while a Host header may keep them */
function isSameHost(origin: string, host: string | undefined): boolean {
  if (!host) return false;
  const strip = (h: string) => h.toLowerCase().replace(/:(80|443)$/, "");
  try {
    return strip(new URL(origin).host) === strip(host);
  } catch {
    return false;
  }
}

export function registerFormRoutes(app: FastifyInstance, db: Db, services: Services): void {
  /** The form behind a uid — or a 404 that does not tell a closed form from a missing type */
  async function openForm(req: FastifyRequest) {
    const query = req.query as Record<string, unknown>;
    const slug = typeof query.ws === "string" && query.ws ? query.ws : "default";
    const workspace = await resolveWorkspace(db, slug);
    const { typeUid } = req.params as { typeUid: string };
    const [type] = await db
      .select()
      .from(contentTypes)
      .where(and(eq(contentTypes.workspaceId, workspace.id), eq(contentTypes.uid, typeUid), formKind))
      .limit(1);
    const options = type ? formOptionsOf(type) : null;
    if (!type || !options?.enabled) throw new NotFoundError(`Form '${typeUid}' not found`);
    return { workspace, type, options };
  }

  /**
   * May this request send to the form? A browser names the page's origin on every POST; a request
   * without one is not a browser on someone else's page (a server, a script) and is left to the limits.
   *
   * A site does not send a visitor's form on by itself — the project would then see the site's address
   * for every visitor and count them as one caller. It answers the POST with a 307 to this address
   * instead, and the visitor's browser sends the form here itself: the per-caller limit is per visitor.
   */
  function originAllowed(req: FastifyRequest, workspace: { settings: unknown }, options: FormOptions): boolean {
    let origin = typeof req.headers.origin === "string" ? req.headers.origin : null;
    if (origin === null) return true;
    if (origin === "null") {
      // A plain HTML form that its site answered with a 307 to this address arrives with `Origin: null`
      // (a browser hides the origin of a navigation once it was redirected to another site) but still says
      // which page it came from. A page on another site cannot make that up, so the page's origin stands in.
      const from = typeof req.headers.referer === "string" ? originOfUrl(req.headers.referer) : null;
      if (!from) return false;
      origin = from;
    }
    if (isSameHost(origin, req.headers.host)) return true;
    const site = (workspace.settings as { seo?: { siteBaseUrl?: string } } | null)?.seo?.siteBaseUrl;
    const allowed = [...options.allowedOrigins, ...(site ? [originOfUrl(site)] : [])];
    return allowed.includes(originOfUrl(origin));
  }

  app.register(async (scope) => {
    // Fastify reads JSON by itself; a plain HTML form needs this. The instance-wide parser (OAuth) keeps
    // one value per key — a group of checkboxes needs them all, so these routes replace it in their own scope.
    const URLENCODED = "application/x-www-form-urlencoded";
    if (scope.hasContentTypeParser(URLENCODED)) scope.removeContentTypeParser(URLENCODED);
    scope.addContentTypeParser(URLENCODED, { parseAs: "string", bodyLimit: BODY_LIMIT }, (_req, body, done) => {
      done(null, parseUrlencoded(String(body)));
    });

    scope.options("/delivery/forms/:typeUid", async (_req, reply) =>
      reply.status(204).header("access-control-allow-methods", "POST, GET, OPTIONS").header("access-control-allow-headers", "content-type").send(),
    );

    scope.get("/delivery/forms/:typeUid", async (req, reply) => {
      const { type } = await openForm(req);
      return reply.header("cache-control", "no-store").send(publicFormDefinition(type));
    });

    scope.post("/delivery/forms/:typeUid", { bodyLimit: BODY_LIMIT }, async (req, reply: FastifyReply) => {
      const { workspace, type, options } = await openForm(req);
      // how to answer: a page for an HTML form, JSON for everything else
      const asPage = String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/x-www-form-urlencoded");
      reply.header("cache-control", "no-store");
      const refuse = (status: number, code: string, message: string) =>
        asPage
          ? reply.status(status).type("text/html; charset=utf-8").send(page("This could not be sent", [`<p>${esc(message)}</p>`]))
          : reply.status(status).send({ error: { code, message, details: null } });

      if (!originAllowed(req, workspace, options)) {
        return refuse(403, "ORIGIN_NOT_ALLOWED", "This form does not take submissions from this site");
      }
      const ip = resolveClientIp(req);
      const key = `${workspace.id}:${type.uid}:${ip ?? "unknown"}`;
      if (!limiter.allow(key, ip ? PER_MINUTE : PER_MINUTE_UNKNOWN)) {
        return refuse(429, "RATE_LIMITED", "Too many submissions — try again in a minute");
      }

      const body = (req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {}) as Record<string, unknown>;
      const done = () =>
        asPage
          ? options.redirectUrl
            ? reply.redirect(options.redirectUrl, 303)
            : reply.status(200).type("text/html; charset=utf-8").send(page("Thank you", ["<p>Your message was sent.</p>"]))
          : reply.status(201).send({ ok: true });

      // A script filled in the field people leave empty: answer as if it worked, store nothing
      const trap = body[HONEYPOT_FIELD];
      if (typeof trap === "string" ? trap.trim() !== "" : trap !== undefined && trap !== null) return done();

      // A demo site's form: checked like any other, kept nowhere, and the sender is told so
      if (options.demo) {
        const message = "This is a demo site — your message was not sent.";
        return asPage
          ? reply.status(200).type("text/html; charset=utf-8").send(page("Demo site", [`<p>${esc(message)}</p>`]))
          : reply.status(200).send({ ok: false, demo: true, message });
      }

      if ((await submissionsToday(db, type.id)) >= options.dailyLimit) {
        return refuse(429, "FORM_LIMIT_REACHED", "This form is not taking more submissions today");
      }
      // the host's ceiling for the whole install (a hosted plan) — none on a self-hosted one
      const monthly = maxFormSubmissionsPerMonth();
      if (monthly !== null && (await formSubmissionsThisMonth(db)) >= monthly) {
        return refuse(429, "FORM_LIMIT_REACHED", "This project is not taking more submissions this month");
      }

      try {
        await storeSubmission({ db, services }, workspace.id, type, body);
      } catch (e) {
        if (!(e instanceof SubmissionRejected)) throw e;
        if (!asPage) throw e; // the error handler answers 422 with details.fields
        const labels = new Map(publicFormDefinition(type).fields.map((f) => [f.name, String((f as { label?: string }).label ?? f.name)]));
        const items = Object.entries(e.fields).map(([name, why]) => `<li>${esc(labels.get(name) ?? "The form")}: ${esc(why)}</li>`);
        return reply.status(422).type("text/html; charset=utf-8").send(page("Some fields need another look", [`<ul>${items.join("")}</ul>`]));
      }
      return done();
    });
  });
}
