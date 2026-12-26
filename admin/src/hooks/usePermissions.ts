/**
 * What the signed-in person may do in the workspace on screen (88-IMPL). Only decides what is shown — the
 * server checks every request itself. The matching rules are the server's (rbac/match.ts).
 */
import { useCallback } from "react";
import { useAuth } from "../auth/AuthProvider";
import type { Me } from "../api/types";

export function allows(permissions: Me["permissions"], action: string, subject: string, locale?: string): boolean {
  // a server that does not send them: show everything and let it answer
  if (permissions === undefined || permissions === "all") return true;
  const covers = (pattern: string) => pattern === "*" || pattern === subject || (pattern.endsWith(":*") && subject.startsWith(pattern.slice(0, -1)));
  return permissions.some(
    (p) => (p.action === "*" || p.action === action) && covers(p.subject) && (!locale || !p.locales || p.locales.includes(locale)),
  );
}

export function useCan(): (action: string, subject: string, locale?: string) => boolean {
  const { state } = useAuth();
  const permissions = state.status === "authed" ? state.me.permissions : undefined;
  return useCallback((action, subject, locale) => allows(permissions, action, subject, locale), [permissions]);
}
