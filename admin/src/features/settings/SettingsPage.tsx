/** Settings group (P11, T3.5) — child routing */
import { NavLink, Navigate, Route, Routes } from "react-router-dom";
import { SectionLayout } from "../../layout/SectionLayout";
import { AccountPage } from "./AccountPage";
import { UsersPage } from "./UsersPage";
import { RolesPage } from "./RolesPage";
import { LocalesPage } from "./LocalesPage";
import { SystemPage } from "./SystemPage";
import { AiPage } from "./AiPage";
import { AccessTokensPage } from "./AccessTokensPage";
import { WorkspacesPage } from "./WorkspacesPage";
import { WebhooksPage } from "./WebhooksPage";
import { ScriptsPage } from "./ScriptsPage";
import { useAuth } from "../../auth/AuthProvider";
import { adminEe } from "../../ee-loader";
import { SystemSubjects } from "../../api/types";
import { useCan } from "../../hooks/usePermissions";
import { NoAccess } from "../../components/common/NoAccess";

// EE items (workflow guard, audit) come from the registry — not included in OSS builds (IMPL-ee-boundary)
const ITEMS = [
  { to: "account", label: "My account" },
  { to: "users", label: "Users" },
  { to: "roles", label: "Roles" },
  { to: "access-tokens", label: "Access tokens" },
  { to: "webhooks", label: "Webhooks" },
  { to: "scripts", label: "Scripts" },
  { to: "locales", label: "Locales" },
  { to: "ai", label: "AI" },
  ...(adminEe?.settingsItems ?? []),
  { to: "system", label: "System" },
];

/** What a page needs to show anything at all (88-IMPL) — a page not named here is open to everyone who is signed in */
const NEEDS: Record<string, string> = {
  users: SystemSubjects.UsersRoles,
  roles: SystemSubjects.UsersRoles,
  "access-tokens": SystemSubjects.McpConsole,
  webhooks: SystemSubjects.Settings,
  ai: SystemSubjects.Settings,
};

export function SettingsPage() {
  const can = useCan();
  const open = (to: string) => !NEEDS[to] || can("read", NEEDS[to]!);
  /** the page, or a word on why it is not shown — a link can lead here even when the menu does not */
  const page = (to: string, el: JSX.Element) => (open(to) ? el : <NoAccess title={ITEMS.find((i) => i.to === to)!.label} />);
  const { state } = useAuth();
  // Workspaces are an install-level resource — the menu shows only to instance administrators (48-IMPL)
  const items = state.status === "authed" && state.me.user.isInstanceAdmin
    ? [...ITEMS.slice(0, -1), { to: "workspaces", label: "Workspaces" }, ITEMS[ITEMS.length - 1]!]
    : ITEMS;
  const eeItemVisible = adminEe?.useSettingsItemVisible?.();
  const eeItems = new Set((adminEe?.settingsItems ?? []).map((i) => i.to));
  const panel = (
    <div className="nav-group">
      {items.filter((i) => open(i.to) && (!eeItemVisible || !eeItems.has(i.to) || eeItemVisible(i.to))).map((i) => (
        <NavLink key={i.to} to={i.to}
          className={({ isActive }) => (isActive ? "nav-item active" : "nav-item")}>
          {i.label}
        </NavLink>
      ))}
    </div>
  );

  return (
    <SectionLayout panelTitle="Settings" panel={panel}>
      <Routes>
        <Route index element={<Navigate to="account" replace />} />
        <Route path="account" element={<AccountPage />} />
        <Route path="users" element={page("users", <UsersPage />)} />
        <Route path="roles" element={page("roles", <RolesPage />)} />
        <Route path="users-roles" element={<Navigate to="../users" replace />} />
        <Route path="access-tokens" element={page("access-tokens", <AccessTokensPage />)} />
        <Route path="webhooks" element={page("webhooks", <WebhooksPage />)} />
        <Route path="scripts" element={<ScriptsPage />} />
        <Route path="locales" element={<LocalesPage />} />
        <Route path="ai" element={page("ai", <AiPage />)} />
        <Route path="system" element={<SystemPage />} />
        <Route path="workspaces" element={<WorkspacesPage />} />
        {(adminEe?.settingsRoutes ?? []).map(({ path, Component }) => (
          <Route key={path} path={path} element={<Component />} />
        ))}
      </Routes>
    </SectionLayout>
  );
}
