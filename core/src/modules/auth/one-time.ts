/**
 * One-time admin login tokens (IMPL-saas-cloud §3 ④) — Prina Cloud "Open admin".
 *
 * The control plane signs a short-lived token with its own Ed25519 key
 * (ONE_TIME_LOGIN_SIGNING_KEY — deliberately NOT the license signing key); the tenant
 * core verifies it with ONE_TIME_LOGIN_PUBLIC_KEY and exchanges it for a normal session.
 *
 * Format: base64url(payloadJson) + "." + base64url(ed25519Signature)
 * Payload: { sub, tenant, hosts, username, iat, exp, jti } — iat/exp are unix seconds,
 *          exp - iat must be within MAX_LIFETIME_SEC (the issuer defaults to 120s).
 *
 * Every Cloud tenant trusts the same public key, so a signature alone does not say which install a link is
 * for. `hosts` does: the request's Host must be one of them, or the link is refused — a link issued for
 * tenant A is worthless on tenant B. (Before 2026-12-14 the core did not check this; any Cloud account
 * could open another tenant's admin with its own link.)
 *
 * Single use: a consumed `jti` is recorded in the install's database (consumeOneTimeId — one row, unique
 * key), so a link stays used across a restart and across instances. The in-memory set below is only the
 * fast first answer inside one process; it alone forgot everything on restart (security review, 2026-12-14).
 */
import { createPrivateKey, createPublicKey, sign, verify, type KeyObject } from "node:crypto";
import { z } from "zod";
import { sql } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import { normalizeHost } from "../mcp/connect-token.js";

export const oneTimePayloadSchema = z.object({
  /** Cloud account id that requested the link */
  sub: z.string().min(1),
  /** Tenant slug the link was issued for */
  tenant: z.string().min(1),
  /** Hostnames of that tenant — the request Host must be one of them (required: no binding, no sign-in) */
  hosts: z.array(z.string().min(1)).min(1).max(10),
  /** Local username to sign in as (must be an instance admin) */
  username: z.string().min(1),
  /** Issued at — unix seconds */
  iat: z.number().int().nonnegative(),
  /** Expiry — unix seconds; at most MAX_LIFETIME_SEC after iat */
  exp: z.number().int().nonnegative(),
  /** Unique id — consumed on first use */
  jti: z.string().min(1),
  /**
   * 61-IMPL: "credentials" = the owner is sent to (re)choose their sign-in ID and password — an install
   * that predates the first-run step, or a forgotten password. Absent = a plain sign-in.
   */
  intent: z.enum(["credentials"]).optional(),
});

export type OneTimePayload = z.infer<typeof oneTimePayloadSchema>;

export type OneTimeErrorReason = "malformed" | "bad_signature" | "expired" | "replayed" | "wrong_host";

export class OneTimeTokenError extends Error {
  constructor(public readonly reason: OneTimeErrorReason) {
    super(`one-time token rejected: ${reason}`);
    this.name = "OneTimeTokenError";
  }
}

/** Longest lifetime the core accepts, regardless of what the issuer put in `exp` */
export const MAX_LIFETIME_SEC = 300;
/** Tolerated clock skew for `iat` in the future */
const CLOCK_SKEW_SEC = 60;

/** jti → exp (unix seconds) of consumed tokens */
const consumed = new Map<string, number>();

function sweep(nowSec: number): void {
  for (const [jti, exp] of consumed) {
    if (exp < nowSec) consumed.delete(jti);
  }
}

/** Forget every consumed id — for tests only */
export function resetOneTimeReplayStore(): void {
  consumed.clear();
}

function decodePart(part: string): Buffer {
  // Buffer.from is lenient; reject anything that does not round-trip as base64url
  const buf = Buffer.from(part, "base64url");
  if (buf.length === 0 || buf.toString("base64url") !== part) {
    throw new OneTimeTokenError("malformed");
  }
  return buf;
}

/**
 * Verify signature, structure, lifetime and single use. Throws OneTimeTokenError.
 * `now` is a Date (defaults to the wall clock) so tests can move time.
 */
export function verifyOneTimeToken(
  token: string,
  publicKeyPem: string,
  /** The request's own Host header (never a forwarded one — see bindingHost) */
  expected: { host: string },
  now: Date = new Date(),
): OneTimePayload {
  const parts = token.trim().split(".");
  if (parts.length !== 2) throw new OneTimeTokenError("malformed");
  const body = decodePart(parts[0]!);
  const sig = decodePart(parts[1]!);

  let key: KeyObject;
  try {
    key = createPublicKey(publicKeyPem);
  } catch {
    throw new OneTimeTokenError("bad_signature");
  }
  let valid = false;
  try {
    valid = verify(null, body, key, sig);
  } catch {
    valid = false;
  }
  if (!valid) throw new OneTimeTokenError("bad_signature");

  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString("utf8"));
  } catch {
    throw new OneTimeTokenError("malformed");
  }
  const result = oneTimePayloadSchema.safeParse(parsed);
  if (!result.success) throw new OneTimeTokenError("malformed");
  const payload = result.data;

  const lifetime = payload.exp - payload.iat;
  if (lifetime <= 0 || lifetime > MAX_LIFETIME_SEC) throw new OneTimeTokenError("malformed");

  const nowSec = Math.floor(now.getTime() / 1000);
  if (payload.iat > nowSec + CLOCK_SKEW_SEC) throw new OneTimeTokenError("malformed");
  if (payload.exp <= nowSec) throw new OneTimeTokenError("expired");
  // checked before the id is consumed: a link tried on the wrong install stays usable on its own
  if (!payload.hosts.map(normalizeHost).includes(normalizeHost(expected.host))) throw new OneTimeTokenError("wrong_host");

  sweep(nowSec);
  if (consumed.has(payload.jti)) throw new OneTimeTokenError("replayed");
  consumed.set(payload.jti, payload.exp);
  return payload;
}

/**
 * Produce a token in the exact format the core accepts. The control plane has its own
 * signer; this one exists so the core's tests pin the format both sides must agree on.
 */
export function signOneTimeToken(payload: OneTimePayload, privateKeyPem: string): string {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  const sig = sign(null, body, createPrivateKey(privateKeyPem));
  return `${body.toString("base64url")}.${sig.toString("base64url")}`;
}

const CONSUMED_KEY_PREFIX = "one-time-used:";

/**
 * Record that a link was used — true the first time, false when it was already used. The row's key is unique,
 * so of two exchanges racing on the same link (two instances, or a restart in between) exactly one wins.
 * Rows of links that have expired anyway are removed on the way.
 */
export async function consumeOneTimeId(db: Db, jti: string, expSec: number, now: Date = new Date()): Promise<boolean> {
  const nowSec = Math.floor(now.getTime() / 1000);
  await db.execute(sql`DELETE FROM instance_settings WHERE key LIKE ${CONSUMED_KEY_PREFIX + "%"} AND (value->>'exp')::bigint < ${nowSec}`);
  const inserted = await db.execute(
    sql`INSERT INTO instance_settings (key, value) VALUES (${CONSUMED_KEY_PREFIX + jti}, ${JSON.stringify({ exp: expSec })}::jsonb) ON CONFLICT (key) DO NOTHING RETURNING key`,
  );
  return inserted.rows.length === 1;
}
