/** Auth routes (T2.1) — login/logout/me */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { asc, eq, inArray } from "drizzle-orm";
import { ActorType } from "@prina/shared";
import { auditLog, userRoles, users, workspaces } from "../../db/schema/index.js";
import type { Db } from "../../db/client.js";
import { verifyPassword } from "../../modules/auth/passwords.js";
import { createLoginThrottle } from "../../modules/auth/login-throttle.js";
import {
  createSession,
  destroySession,
  pruneExpiredSessions,
} from "../../modules/auth/sessions.js";
import {
  clearSessionCookie,
  extractToken,
  setSessionCookie,
} from "../auth-hooks.js";
import type { Services } from "../../commands/context.js";
import { buildCommandCtx, buildIdentityCtx } from "../request-context.js";
import { AppError } from "../../lib/errors.js";
import { loadActorPermissions } from "../../modules/rbac/service.js";
import { registerOneTimeLoginRoutes } from "./auth-one-time.js";
import { z } from "zod";
import { credentialsPendingFor, setOwnerCredentials } from "../../modules/auth/owner-credentials.js";
import { usernameSchema } from "../../modules/auth/username.js";

/** 61-IMPL: what the owner chooses at first sign-in */
const ownerCredentialsInput = z.object({ username: usernameSchema, password: z.string().min(8).max(200) });
import { workspaceCreate, workspaceDelete, workspaceUpdate } from "../../modules/workspace/commands.js";
import { workspaceExport, workspaceImport } from "../../modules/workspace/transfer.js";
import {
  passwordChange,
  profileGet,
  profileUpdate,
} from "../../modules/auth/profile-commands.js";

const SESSION_MAX_AGE_SEC = 30 * 24 * 60 * 60;

export interface AuthRouteOptions {
  /** ONE_TIME_LOGIN_PUBLIC_KEY — enables /api/auth/one-time (IMPL-saas-cloud §3 ④) */
  oneTimeLoginPublicKey?: string;
  /** Edition hook (49-IMPL): a reason to refuse an otherwise correct password sign-in, or null */
  passwordLoginGuard?: (db: Db, user: { id: string; isInstanceAdmin: boolean }) => Promise<string | null>;
}

export function registerAuthRoutes(
  app: FastifyInstance,
  db: Db,
  services: Services,
  opts: AuthRouteOptions = {},
): void {
  const throttle = createLoginThrottle();

  /**
   * What this person may do in the workspace on screen (88-IMPL), so the admin can leave out what would be
   * refused. A hint for the screen only: every command still checks for itself. "all" = instance administrator.
   */
  const permissionsOnScreen = async (req: FastifyRequest) => {
    try {
      const rows = await loadActorPermissions(await buildCommandCtx(req, db, services));
      return rows === "bypass" ? ("all" as const) : rows.map(({ action, subject, locales }) => ({ action, subject, locales }));
    } catch (err) {
      if (err instanceof AppError) return []; // no such workspace, or not a member of it
      throw err;
    }
  };

  if (opts.oneTimeLoginPublicKey) {
    registerOneTimeLoginRoutes(app, db, {
      publicKeyPem: opts.oneTimeLoginPublicKey,
      sessionMaxAgeSec: SESSION_MAX_AGE_SEC,
    });
  }

  app.post("/api/auth/login", async (req, reply) => {
    const body = req.body as { username?: string; password?: string };
    if (!body?.username || !body?.password) {
      return reply.status(422).send({
        error: { code: "VALIDATION_ERROR", message: "username and password are required", details: null },
      });
    }
    // Sign-in is internet-reachable once a public address is claimed (the OAuth screen
    // posts here), so repeated guesses get locked out per username+IP
    const throttleKey = `${body.username.trim().toLowerCase()}|${req.ip}`;
    const verdict = throttle.check(throttleKey);
    if (verdict.retryAfter > 0) {
      return reply
        .status(429)
        .header("retry-after", String(verdict.retryAfter))
        .send({
          error: {
            code: "TOO_MANY_ATTEMPTS",
            message: `Too many sign-in attempts — try again in ${verdict.retryAfter}s`,
            details: null,
          },
        });
    }
    const [user] = await db
      .select()
      .from(users)
      .where(eq(users.username, body.username.trim().toLowerCase()))
      .limit(1);
    const ok =
      user?.passwordHash && user.isActive
        ? await verifyPassword(body.password, user.passwordHash)
        : false;
    if (!ok || !user) {
      throttle.recordFailure(throttleKey);
      return reply.status(401).send({
        error: {
          code: "INVALID_CREDENTIALS",
          message: "ID or password is incorrect",
          details: null,
        },
      });
    }
    throttle.recordSuccess(throttleKey);

    // Asked only once the password is known to be right, so the answer tells a guesser nothing
    const refused = await opts.passwordLoginGuard?.(db, user);
    if (refused) {
      return reply.status(403).send({ error: { code: "SSO_REQUIRED", message: refused, details: null } });
    }

    await pruneExpiredSessions(db);
    const token = await createSession(db, user.id);
    setSessionCookie(req, reply, token, SESSION_MAX_AGE_SEC);
    await db.insert(auditLog).values({
      workspaceId: null,
      actorType: ActorType.Human,
      actorId: user.id,
      actorLabel: user.name,
      action: "auth.login",
      resourceType: "session",
    });
    const { passwordHash: _ph, ...safe } = user;
    return { user: safe, token };
  });

  app.post("/api/auth/logout", async (req, reply) => {
    const token = extractToken(req);
    if (token) await destroySession(db, token);
    clearSessionCookie(req, reply);
    return { ok: true };
  });

  app.get("/api/auth/me", async (req, reply) => {
    if (!req.prinaUser) {
      return reply.status(401).send({
        error: { code: "UNAUTHORIZED", message: "Sign in required", details: null },
      });
    }
    const memberships = await db
      .select({ workspaceId: userRoles.workspaceId, roleId: userRoles.roleId })
      .from(userRoles)
      .where(eq(userRoles.userId, req.prinaUser.id));
    const { passwordHash: _ph, ...safe } = req.prinaUser;
    // 61-IMPL: the owner of a hosted install picks their ID and password before the admin opens
    const credentialsPending = await credentialsPendingFor(db, req.prinaUser);
    return { user: safe, memberships, permissions: await permissionsOnScreen(req), ...(credentialsPending ? { credentialsPending: true } : {}) };
  });

  // 61-IMPL — the owner's first-run step: choose the sign-in ID and password (no current password: nobody
  // knows it; the session came from a link the control plane signed). Refused once the mark is cleared.
  app.post("/api/auth/credentials", async (req, reply) => {
    if (!req.prinaUser) {
      return reply.status(401).send({ error: { code: "UNAUTHORIZED", message: "Sign in required", details: null } });
    }
    const input = ownerCredentialsInput.parse(req.body);
    const result = await setOwnerCredentials(db, req.prinaUser, input);
    await db.insert(auditLog).values({
      workspaceId: null, actorType: ActorType.Human, actorId: result.id, actorLabel: req.prinaUser.name,
      action: "auth.owner_credentials.set", resourceType: "user", resourceId: result.id,
      payload: { usernameChanged: result.username !== req.prinaUser.username },
    });
    // every session of the account was dropped — reissue one for this device
    const token = await createSession(db, result.id);
    setSessionCookie(req, reply, token, SESSION_MAX_AGE_SEC);
    return { ok: true, username: result.username };
  });

  // ── My Account ────────────────────────────────────────────────
  app.get("/api/auth/profile", async (req) =>
    profileGet.run({}, await buildIdentityCtx(req, db, services)),
  );

  app.put("/api/auth/profile", async (req) =>
    profileUpdate.run(req.body, await buildIdentityCtx(req, db, services)),
  );

  app.post("/api/auth/password", async (req, reply) => {
    const ctx = await buildIdentityCtx(req, db, services);
    const result = await passwordChange.run(req.body, ctx);
    // The command invalidated all sessions, so reissue a session for the current device
    const token = await createSession(db, result.id);
    setSessionCookie(req, reply, token, SESSION_MAX_AGE_SEC);
    return { ok: true, token };
  });

  /**
   * List of accessible workspaces — for the workspace switcher (T3.1).
   * An identity-scoped query needed before a workspace is determined, so it sits at the same level as /me.
   */
  // 48-IMPL — create a workspace (instance administrators; the command checks)
  app.post("/api/workspaces", async (req, reply) => {
    if (!req.prinaUser) {
      return reply.status(401).send({ error: { code: "UNAUTHORIZED", message: "Sign in required", details: null } });
    }
    const created = await workspaceCreate.run(req.body ?? {}, await buildIdentityCtx(req, db, services));
    return reply.status(201).send(created);
  });

  // Template gallery (IMPL-template-gallery §3-3) — one workspace as a bundle, and a bundle into an empty
  // workspace. Instance administrators only (the commands check); not reachable with access tokens.
  app.post("/api/workspaces/:slug/export", async (req, reply) => {
    if (!req.prinaUser) return reply.status(401).send({ error: { code: "UNAUTHORIZED", message: "Sign in required", details: null } });
    const bundle = await workspaceExport.run({ slug: (req.params as { slug: string }).slug }, await buildIdentityCtx(req, db, services));
    // A local-storage install hands out paths on itself — make them addresses the copier can use
    const origin = `${req.protocol}://${req.headers.host ?? ""}`;
    for (const a of bundle.assets) {
      if (typeof a.downloadUrl === "string" && a.downloadUrl.startsWith("/")) a.downloadUrl = origin + a.downloadUrl;
    }
    for (const s of bundle.kb?.sources ?? []) {
      if (typeof s.downloadUrl === "string" && s.downloadUrl.startsWith("/")) s.downloadUrl = origin + s.downloadUrl;
    }
    return bundle;
  });

  // With `create`, the workspace is made first and removed again if the import fails
  app.post("/api/workspaces/import", { bodyLimit: 64 * 1024 * 1024 }, async (req, reply) => {
    if (!req.prinaUser) return reply.status(401).send({ error: { code: "UNAUTHORIZED", message: "Sign in required", details: null } });
    const body = (req.body ?? {}) as { into?: unknown; create?: { slug?: unknown; name?: unknown }; bundle?: unknown; siteBaseUrl?: unknown; forms?: unknown };
    const ctx = await buildIdentityCtx(req, db, services);
    let created: { id: string; slug: string } | null = null;
    if (body.create) {
      created = await workspaceCreate.run({ slug: body.create.slug, name: body.create.name }, ctx);
    }
    try {
      const out = await workspaceImport.run(
        { into: created ? created.slug : body.into, bundle: body.bundle, siteBaseUrl: body.siteBaseUrl, forms: body.forms },
        ctx,
      );
      const origin = `${req.protocol}://${req.headers.host ?? ""}`;
      for (const f of [...out.files, ...out.kbFiles]) if (f.upload.url.startsWith("/")) f.upload = { ...f.upload, url: origin + f.upload.url };
      return reply.status(201).send(out);
    } catch (e) {
      if (created) await workspaceDelete.run({ id: created.id, confirm: created.slug }, ctx).catch(() => {});
      throw e;
    }
  });

  app.patch("/api/workspaces/:id", async (req, reply) => {
    if (!req.prinaUser) return reply.status(401).send({ error: { code: "UNAUTHORIZED", message: "Sign in required", details: null } });
    const body = (req.body ?? {}) as { name?: unknown; kind?: unknown };
    return workspaceUpdate.run({ id: (req.params as { id: string }).id, name: body.name, kind: body.kind }, await buildIdentityCtx(req, db, services));
  });

  app.delete("/api/workspaces/:id", async (req, reply) => {
    if (!req.prinaUser) return reply.status(401).send({ error: { code: "UNAUTHORIZED", message: "Sign in required", details: null } });
    const body = (req.body ?? {}) as { confirm?: unknown };
    return workspaceDelete.run({ id: (req.params as { id: string }).id, confirm: body.confirm ?? "" }, await buildIdentityCtx(req, db, services));
  });

  app.get("/api/workspaces", async (req, reply) => {
    if (!req.prinaUser) {
      return reply.status(401).send({
        error: { code: "UNAUTHORIZED", message: "Sign in required", details: null },
      });
    }
    if (req.prinaUser.isInstanceAdmin) {
      return db.select().from(workspaces).orderBy(asc(workspaces.slug));
    }
    const memberships = await db
      .select({ workspaceId: userRoles.workspaceId })
      .from(userRoles)
      .where(eq(userRoles.userId, req.prinaUser.id));
    const ids = [...new Set(memberships.map((m) => m.workspaceId))];
    if (ids.length === 0) return [];
    return db
      .select()
      .from(workspaces)
      .where(inArray(workspaces.id, ids))
      .orderBy(asc(workspaces.slug));
  });
}
