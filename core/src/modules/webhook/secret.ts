/**
 * A webhook's signing secret (70-IMPL-webhooks).
 *
 * Prina makes the secret, shows it once, and signs every delivery with it. It has to be read back to sign,
 * so it cannot be stored as a hash: it is sealed under PRINA_SECRET_KEY when the install has one, and kept
 * as it is otherwise — an install without that key can still use webhooks. What a leaked secret allows is
 * forging a notification to the receiver, not reading or changing anything here.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { secretBoxFromEnv } from "../../lib/secret-box.js";

const SEALED = /^v1\.[\w-]+\.[\w-]+\.[\w-]*$/;

export const newWebhookSecret = (): string => `whsec_${randomBytes(32).toString("base64url")}`;

export function storeSecret(plain: string): string {
  const box = secretBoxFromEnv(process.env.PRINA_SECRET_KEY);
  return box ? box.seal(plain) : plain;
}

/** The secret as it signs — null when it was sealed under a key this install no longer has */
export function readSecret(stored: string): string | null {
  if (!SEALED.test(stored)) return stored;
  const box = secretBoxFromEnv(process.env.PRINA_SECRET_KEY);
  if (!box) return null;
  try {
    return box.open(stored);
  } catch {
    return null;
  }
}

/** `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">` — the time is signed so a captured request cannot be replayed later */
export function signWebhookBody(secret: string, body: string, at: Date = new Date()): string {
  const t = Math.floor(at.getTime() / 1000);
  const v1 = createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");
  return `t=${t},v1=${v1}`;
}

/** What a receiver does with the `X-Prina-Signature` header — here for tests and as the reference */
export function verifyWebhookSignature(secret: string, header: string, body: string, opts: { toleranceSec?: number; now?: Date } = {}): boolean {
  const parts = Object.fromEntries(header.split(",").map((p) => p.trim().split("=") as [string, string]));
  const t = Number(parts.t);
  if (!Number.isFinite(t) || !parts.v1) return false;
  const tolerance = opts.toleranceSec ?? 300;
  if (Math.abs((opts.now ?? new Date()).getTime() / 1000 - t) > tolerance) return false;
  const expected = createHmac("sha256", secret).update(`${t}.${body}`).digest();
  const given = Buffer.from(parts.v1, "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}
