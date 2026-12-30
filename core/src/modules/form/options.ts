/**
 * A form type's settings (76-IMPL F2) — `content_types.options.form`.
 * Creating a form type does not open it: submissions are taken only once `enabled` is set.
 */
import { z } from "zod";

/** Submissions a form takes in one day unless its settings say otherwise */
export const DEFAULT_DAILY_LIMIT = 500;

const originOf = (value: string): string | null => {
  try {
    const u = new URL(value);
    return u.protocol === "http:" || u.protocol === "https:" ? u.origin : null;
  } catch {
    return null;
  }
};

export const formOptionsSchema = z
  .object({
    /** take submissions on the public plane */
    enabled: z.boolean().optional(),
    /**
     * Other sites whose pages may send to this form (their origin: scheme + host). The project's own
     * address and the workspace's site address are always allowed.
     */
    allowedOrigins: z
      .array(z.string().max(300))
      .max(20)
      .optional()
      .transform((list, ctx) => {
        if (!list) return undefined;
        const out: string[] = [];
        for (const [i, raw] of list.entries()) {
          const origin = originOf(raw.trim());
          if (!origin) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: [i], message: "An allowed origin is a site address, e.g. https://www.example.com" });
            continue;
          }
          if (!out.includes(origin)) out.push(origin);
        }
        return out;
      }),
    /**
     * Where a plain HTML form lands after it was sent. Kept here and never taken from the request —
     * a form that redirects wherever the sender says is an open redirect.
     */
    redirectUrl: z
      .string()
      .max(500)
      .regex(/^https?:\/\//, "The address must start with http:// or https://")
      .nullable()
      .optional(),
    /** submissions per calendar day (the server's) — counted from the database, so it holds across instances */
    dailyLimit: z.number().int().min(1).max(100_000).optional(),
    /**
     * A demo site's form (template gallery): it answers like an open form but keeps nothing — the sender is
     * told this is a demo. A copy of the site starts with this off.
     */
    demo: z.boolean().optional(),
    /**
     * A record type that is written by the system only and never takes anything from the public plane
     * (81-IMPL: a site's members and their sign-ins). Set when the type is made; it cannot be taken off
     * afterwards (content-type commands), and `enabled` means nothing beside it.
     */
    closed: z.boolean().optional(),
  })
  .strict()
  .refine((o) => !(o.closed && o.enabled), { message: "This record type is written by the system — it cannot take submissions" });

export interface FormOptions {
  enabled: boolean;
  allowedOrigins: string[];
  redirectUrl: string | null;
  dailyLimit: number;
  demo: boolean;
  closed: boolean;
}

/** The settings of a form type with their defaults filled in */
export function formOptionsOf(type: { options: Record<string, unknown> | null }): FormOptions {
  const raw = ((type.options ?? {}) as { form?: Record<string, unknown> }).form ?? {};
  return {
    enabled: raw.enabled === true && raw.closed !== true,
    allowedOrigins: Array.isArray(raw.allowedOrigins) ? raw.allowedOrigins.filter((o): o is string => typeof o === "string") : [],
    redirectUrl: typeof raw.redirectUrl === "string" && raw.redirectUrl ? raw.redirectUrl : null,
    dailyLimit: typeof raw.dailyLimit === "number" ? raw.dailyLimit : DEFAULT_DAILY_LIMIT,
    demo: raw.demo === true,
    closed: raw.closed === true,
  };
}

/** The origin of an address, or null when it is not an http(s) address */
export const originOfUrl = originOf;
