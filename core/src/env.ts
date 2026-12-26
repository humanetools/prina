import { z } from "zod";
import { parseProxyTrust } from "./http/proxy-trust.js";

/**
 * Environment variable schema — validated at startup; missing vars die fast with a clear error (T0.2).
 * Sensitive values must only be injected via environment variables.
 */
const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  HOST: z.string().default("0.0.0.0"),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),
  /**
   * Trust X-Forwarded-* from the immediate upstream (reverse proxy, fly.io, CDN).
   * "true" makes req.ip / req.protocol follow the proxy headers — needed for the login
   * throttle key and the Secure cookie flag behind TLS termination. Leave "false" on a
   * directly exposed host: clients could spoof X-Forwarded-For and dodge the throttle.
   *
   * Better than "true": the proxies' own addresses, comma-separated (IPs or CIDRs, e.g.
   * "10.0.0.0/8,172.16.0.0/12"). The headers are then believed only from those peers, and the visitor's
   * address is the first hop that is not one of them — which a visitor cannot forge. With "true" every hop
   * is believed, so the address read from X-Forwarded-For is whatever the visitor wrote; decisions that
   * grant something by network location (the Safe Zone) do not use it (see http/client-ip.ts).
   */
  TRUST_PROXY: z
    .string()
    .default("false")
    .refine((v) => parseProxyTrust(v) !== null, { message: 'must be "true", "false", or a comma-separated list of IP addresses / CIDR ranges' }),
  /**
   * Which plane this instance serves (split deployment: admin on the intranet, delivery on the
   * public net, same image + same DB/S3). `all` = today's single instance. `delivery` answers
   * only the public surface (/delivery, /img, /mcp/delivery, /.well-known, /health, /) — every
   * admin/management route is 404 at the core, not just at the proxy — and runs no embedding
   * worker. `admin` serves everything and owns the workers.
   */
  PRINA_PLANE: z.enum(["all", "admin", "delivery"]).default("all"),

  /** e.g. postgres://user:pass@host:5432/prina */
  DATABASE_URL: z.string().url({ message: "DATABASE_URL is required (postgres://...)" }),

  /** Admin build output path — statically served at /admin when present */
  ADMIN_DIST_PATH: z.string().optional(),
  /**
   * Extra scripts for the admin page — https URLs separated by commas or whitespace, each loaded with
   * `<script defer>` (deployment tooling such as a notes overlay). Empty = nothing is added.
   */
  ADMIN_EXTRA_SCRIPTS: z.string().optional(),

  /** S3-compatible storage (becomes required in Phase 4) */
  S3_ENDPOINT: z.string().optional(),
  S3_BUCKET: z.string().optional(),
  S3_ACCESS_KEY: z.string().optional(),
  S3_SECRET_KEY: z.string().optional(),
  S3_REGION: z.string().default("us-east-1"),
  /**
   * S3 addressing style for S3_ENDPOINT. Leave unset: path style (`<host>/<bucket>/<key>`) is used for
   * MinIO, RustFS, Supabase Storage and the like, and virtual-hosted style (`<bucket>.<host>/<key>`) for
   * Alibaba Cloud OSS, which rejects path style. Set "true"/"false" only to override that choice.
   * "" is treated as unset.
   */
  S3_FORCE_PATH_STYLE: z.preprocess(
    (v) => (v === "" ? undefined : v),
    z.enum(["true", "false"]).optional(),
  ),

  /** imgproxy sidecar (Phase 4) — internal address the core proxies to (never sent to browsers) */
  IMGPROXY_URL: z.string().optional(),
  IMGPROXY_KEY: z.string().optional(),
  IMGPROXY_SALT: z.string().optional(),
  /**
   * Public base of rendition URLs (IMPL-saas-cloud §3 ⑥). Signed rendition paths are
   * served through the core's `GET /img/*` proxy, so the default is the path-only `/img`
   * (same-origin, works behind any host). Set an absolute value — e.g.
   * `https://acme.example.com/img` — when renditions must be absolute (API consumers on
   * another origin). Optional; "" is treated as unset.
   */
  IMGPROXY_PUBLIC_URL: z.preprocess(
    (v) => (v === "" ? undefined : v),
    z.string().optional(),
  ),

  /**
   * How `/delivery/assets/:id` hands out a stored file that is not converted by imgproxy (69-IMPL):
   * `stream` (default) — the core streams it on the same address, so it comes from the site's own domain
   * and a CDN in front can cache it; `redirect` — a signed storage address (the browser fetches from the
   * bucket's domain). Optional; "" is treated as unset.
   */
  DELIVERY_ASSET_MODE: z.preprocess(
    (v) => (v === "" ? undefined : v),
    z.enum(["stream", "redirect"]).optional(),
  ),

  /**
   * Which other origins may read `/delivery/*` responses from a browser (85-IMPL). Unset: any
   * (`Access-Control-Allow-Origin: *` — a page on another domain can load Prina's fragments, as embed.js
   * does). `off`: none — for a site that relays delivery on its own address. Or a comma-separated list of
   * origins (scheme and host, no path): only those. A value that is not one of these stops the start —
   * a misspelt list must not pass for a closed one. Optional; "" is treated as unset.
   */
  DELIVERY_CORS_ORIGINS: z.preprocess(
    (v) => (v === "" ? undefined : v),
    z
      .string()
      .refine(
        (v) => v.trim().toLowerCase() === "off" || v.trim() === "*" || v.split(",").every((o) => /^https?:\/\/[^/\s,]+$/i.test(o.trim())),
        "must be `off`, `*`, or a comma-separated list of origins such as https://www.example.com (scheme and host, no path)",
      )
      .optional(),
  ),

  /** Local storage fallback directory when S3 is not configured (dev/demo only) */
  LOCAL_STORAGE_DIR: z.string().optional(),

  /** Whitelabel (T8.5) — all optional: default Prina branding when unset.
   *  compose passes unset vars as empty strings, so "" is treated as unset. */
  BRAND_NAME: z.string().optional(),
  BRAND_LOGO_URL: z.preprocess(
    (v) => (v === "" ? undefined : v),
    z.string().url().optional(),
  ),
  /** Theme token override JSON — e.g. {"light":{"--accent":"#2563eb"},"dark":{"--accent":"#60a5fa"}} */
  BRAND_THEME: z.string().optional(),

  /** License (T8.2) — all optional: when unset, only surfaced as unlicensed (no blocking) */
  LICENSE_KEY: z.string().optional(),
  /** Unset = air-gapped mode (offline signature verification only, no reporting) */
  LICENSE_SERVER_URL: z.preprocess(
    (v) => (v === "" ? undefined : v),
    z.string().url().optional(),
  ),
  /** Grace period in days when license server is unreachable (§3: no immediate blocking) */
  LICENSE_GRACE_DAYS: z.coerce.number().int().positive().default(14),

  /**
   * One-time admin login (IMPL-saas-cloud §3 ④) — Ed25519 public key (SPKI PEM) of the
   * Prina Cloud control plane's ONE_TIME_LOGIN_SIGNING_KEY (a separate key from the
   * license key). When set, `GET|POST /api/auth/one-time` exchanges a signed short-lived
   * token for an admin session. Optional; unset/"" leaves the route absent (404) —
   * on-prem installs never need it.
   */
  ONE_TIME_LOGIN_PUBLIC_KEY: z.preprocess(
    (v) => (v === "" ? undefined : v),
    z.string().optional(),
  ),

  /**
   * Key for secrets stored in the database (49-IMPL) — 32 random bytes as 64 hex characters or
   * base64. Optional: without it the install runs as before and only features that must store a
   * secret (single sign-on client secrets) refuse to save. Losing the key makes those secrets
   * unreadable; it is never rotated automatically.
   */
  PRINA_SECRET_KEY: z.preprocess(
    (v) => (v === "" ? undefined : v),
    z.string().optional(),
  ),
});

export type Env = z.infer<typeof envSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join(".")}: ${i.message}`)
      .join("\n");
    // Cannot start — logger not initialized yet, so write to stderr directly
    console.error(`[prina-core] Environment validation failed:\n${issues}`);
    process.exit(1);
  }
  return parsed.data;
}
