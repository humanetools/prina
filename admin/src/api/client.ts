/** fetch wrapper — session cookie + workspace header. Distinguishes errors by status code */
import { useSyncExternalStore } from "react";

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details: unknown = null,
  ) {
    super(message);
  }
}

/**
 * Readable text for a failed request. The command pipeline puts the per-field zod messages in
 * details.issues and leaves message as a generic "<command>: input is not valid", so preferring
 * issues is the difference between "why" and "something is wrong".
 */
export function apiErrorMessage(e: unknown, fallback: string): string {
  if (!(e instanceof ApiError)) return fallback;
  const issues = (e.details as { issues?: string[] } | null)?.issues;
  return issues?.length ? issues.join(" · ") : e.message;
}

const WORKSPACE_KEY = "prina.workspace";

export function getWorkspaceSlug(): string {
  return localStorage.getItem(WORKSPACE_KEY) ?? "default";
}

const workspaceListeners = new Set<() => void>();

export function setWorkspaceSlug(slug: string): void {
  localStorage.setItem(WORKSPACE_KEY, slug);
  for (const fn of workspaceListeners) fn();
}

/**
 * The workspace in use, for a component whose own shape depends on it (which sections exist, where the
 * app opens) — it re-renders when the workspace is switched, even if no query result of its own changes.
 */
export function useWorkspaceSlug(): string {
  return useSyncExternalStore(
    (fn) => {
      workspaceListeners.add(fn);
      return () => workspaceListeners.delete(fn);
    },
    getWorkspaceSlug,
  );
}

// ── No answer (88-IMPL) ──
// A request can end without the server having answered: the connection was cut on the way, or a proxy in between
// answered for it (502/503/504 without our error body). Reading, saving a whole value and deleting may safely be
// sent again, so they are — twice, shortly after. Creating may not: it could have arrived the first time.

const RETRY_AFTER_MS = [400, 1500];
const REPEATABLE = new Set(["GET", "PUT", "DELETE"]);

const isGateway = (res: Response, data: unknown): boolean =>
  [502, 503, 504].includes(res.status) && !(data as { error?: unknown } | null)?.error;

/** `status` 0 = nothing came back at all */
function noAnswer(method: string, status = 0): ApiError {
  const what = status ? `The server is not answering (${status})` : "The connection to the server was cut before an answer came";
  const then = method === "GET"
    ? "check your network and try again."
    : REPEATABLE.has(method)
      ? "nothing on this screen is lost. Check your network and try again."
      : "check whether the change arrived before you try again.";
  return new ApiError(status, "NO_ANSWER", `${what} — ${then}`);
}

async function untilAnswered(send: () => Promise<Response>, method: string, signal?: AbortSignal) {
  for (let i = 0; ; i++) {
    const last = !REPEATABLE.has(method) || i >= RETRY_AFTER_MS.length;
    try {
      const res = await send();
      const data = res.status === 204 ? null : await res.json().catch(() => null);
      if (last || !isGateway(res, data)) return { res, data, again: i > 0 };
    } catch (e) {
      // the person left the screen, or the code is wrong — neither is a lost connection
      if (signal?.aborted || !(e instanceof TypeError)) throw e;
      if (last) throw noAnswer(method);
    }
    await new Promise((r) => setTimeout(r, RETRY_AFTER_MS[i]));
    signal?.throwIfAborted();
  }
}

export async function api<T>(
  path: string,
  options: { method?: string; body?: unknown; signal?: AbortSignal } = {},
): Promise<T> {
  const method = options.method ?? "GET";
  const send = () => fetch(path, {
    method,
    signal: options.signal,
    credentials: "same-origin",
    headers: {
      ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
      "x-prina-workspace": getWorkspaceSlug(),
    },
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const { res, data, again } = await untilAnswered(send, method, options.signal);
  if (res.status === 204) return undefined as T;
  // a delete that was cut off had gone through after all: the second try finds nothing left to delete
  if (again && method === "DELETE" && res.status === 404) return {} as T;
  if (!res.ok) {
    if (isGateway(res, data)) throw noAnswer(method, res.status);
    const err = data?.error ?? {};
    throw new ApiError(
      res.status,
      err.code ?? "UNKNOWN",
      err.message ?? `Request failed (${res.status})`,
      err.details ?? null,
    );
  }
  return data as T;
}
